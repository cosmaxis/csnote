import { expect, test, type Page } from '@playwright/test';

const WORKSPACE_DB_NAME = 'cosmaxis-lattis-workspace-v1';
const WELCOME_TITLE = 'Welcome to Cosmaxis Lattis';

function workspaceNav(page: Page) {
  return page.getByRole('navigation', { name: 'Workspace navigation' });
}

function noteStream(page: Page) {
  return page.getByRole('region', { name: 'Notes list and search' });
}

/** Waits until the workspace shell has rendered (React mounted, shortcuts bound). */
async function openFreshWorkspace(page: Page): Promise<void> {
  await page.goto('/');
  await expect(
    workspaceNav(page).getByRole('button', { name: /All Notes/ })
  ).toBeVisible();
}

/**
 * Reads the persisted `notes` key straight out of the workspace IndexedDB so the test
 * proves durable on-device storage instead of trusting in-memory React state.
 * Returns '' while the database or key is not written yet (used with expect.poll).
 */
async function readPersistedNotesText(page: Page): Promise<string> {
  return page.evaluate(async (dbName) => {
    const databases = (await indexedDB.databases?.()) ?? [];
    if (!databases.some((db) => db.name === dbName)) return '';
    return await new Promise<string>((resolve) => {
      const request = indexedDB.open(dbName);
      request.onerror = () => resolve('');
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.close();
          resolve('');
          return;
        }
        const tx = db.transaction('kv', 'readonly');
        const get = tx.objectStore('kv').get('notes');
        get.onsuccess = () => {
          db.close();
          const notes = Array.isArray(get.result) ? get.result : [];
          resolve(
            notes
              .map((n: { title?: string; content?: string }) => `${n.title ?? ''}\n${n.content ?? ''}`)
              .join('\n---\n')
          );
        };
        get.onerror = () => {
          db.close();
          resolve('');
        };
      };
    });
  }, WORKSPACE_DB_NAME);
}

/**
 * Captures a note through the Quick Capture dialog with the AI queue and immediate
 * PQ seal toggles switched off, keeping the flow fully offline and deterministic.
 */
async function capturePlainNote(page: Page, title: string, content: string): Promise<void> {
  await page.keyboard.press('n');
  const capture = page.getByRole('dialog', { name: 'Quick Brain-Dump Capture' });
  await expect(capture).toBeVisible();

  await capture.getByLabel('Optional title', { exact: true }).fill(title);
  await capture.getByRole('textbox', { name: 'Raw thought content' }).fill(content);
  await capture.getByLabel(/Queue in AI Review Inbox/).uncheck();
  await capture.getByLabel(/Seal locally with ML-KEM-768/).uncheck();

  await capture.getByRole('button', { name: 'Save Draft', exact: true }).click();
  await expect(capture).toBeHidden();
  await expect(page.getByText('Saved draft locally', { exact: true })).toBeVisible();
}

test('first-run onboarding renders the single Welcome note and zeroed preview STRK wallet', async ({
  page,
}) => {
  await openFreshWorkspace(page);

  // The dashboard resume card features the single seeded Welcome note.
  await expect(
    page.getByRole('heading', { name: WELCOME_TITLE, exact: true })
  ).toBeVisible();

  // Exactly one note exists on first run: the Lattis engine footer states the index size.
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Lattis Command Search and Workspace AI' });
  await expect(palette).toBeVisible();
  await expect(palette.getByText('1 indexed in Lattis Engine', { exact: true })).toBeVisible();
  await expect(palette.getByRole('button', { name: new RegExp(WELCOME_TITLE) })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  // Zeroed preview STRK wallet: sidebar meter shows 0.000 STRK credits.
  await expect(page.getByText('0.000 STRK', { exact: true })).toBeVisible();

  // Vault preview cards confirm every STRK balance starts at zero.
  await workspaceNav(page).getByRole('button', { name: /PQ Vault/ }).click();
  await expect(
    page.getByRole('heading', { name: /Post-Quantum Vault & Starknet/ })
  ).toBeVisible();
  await expect(page.getByText('0.0000 STRK', { exact: true })).toBeVisible();
  await expect(page.getByText('0.0 STRK', { exact: true })).toBeVisible();
});

test('quick capture (N), markdown + checklist toggling, and IndexedDB persistence across reload', async ({
  page,
}) => {
  await openFreshWorkspace(page);

  const content = [
    '## Launch Plan',
    '- [ ] First task item',
    '- [ ] Second task item',
    '',
    'Final **bold** statement',
  ].join('\n');
  await capturePlainNote(page, 'E2E Launch Plan', content);

  // The editor auto-opens Smart View because the note has Markdown structure.
  await expect(page.getByText('Launch Plan', { exact: true })).toBeVisible();
  // Markdown inline formatting is consumed, not shown as raw asterisks.
  await expect(page.getByText('Final bold statement', { exact: true })).toBeVisible();

  const firstTask = page.getByRole('checkbox', { name: 'First task item', exact: true });
  const secondTask = page.getByRole('checkbox', { name: 'Second task item', exact: true });
  await expect(firstTask).toHaveAttribute('aria-checked', 'false');
  await expect(secondTask).toHaveAttribute('aria-checked', 'false');

  await firstTask.click();
  await expect(firstTask).toHaveAttribute('aria-checked', 'true');
  await expect(secondTask).toHaveAttribute('aria-checked', 'false');

  // The debounced IndexedDB writer must durably store the toggled content.
  await expect
    .poll(() => readPersistedNotesText(page), { timeout: 15_000 })
    .toContain('[x] First task item');

  // Full page reload: state must come back purely from IndexedDB.
  await page.reload();
  await openFreshWorkspace(page);

  await workspaceNav(page).getByRole('button', { name: /All Notes/ }).click();
  const capturedNote = noteStream(page).getByRole('button', { name: /E2E Launch Plan/ });
  await expect(capturedNote).toBeVisible();
  await capturedNote.click();

  // Markdown rendering and the checklist toggle survived the reload.
  await expect(page.getByText('Launch Plan', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('checkbox', { name: 'First task item', exact: true })
  ).toHaveAttribute('aria-checked', 'true');
  await expect(
    page.getByRole('checkbox', { name: 'Second task item', exact: true })
  ).toHaveAttribute('aria-checked', 'false');
});

test('Cmd/Ctrl+K Lattis Search fuzzy query and operator filtering (cat:, is:pinned)', async ({
  page,
}) => {
  await openFreshWorkspace(page);

  // A second unpinned, uncategorized note makes operator exclusion observable.
  await capturePlainNote(
    page,
    'Meridian ledger reconciliation',
    'quarterly closeout scratchpad'
  );

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Lattis Command Search and Workspace AI' });
  await expect(palette).toBeVisible();
  await expect(palette.getByText('2 indexed in Lattis Engine', { exact: true })).toBeVisible();

  const input = palette.getByRole('searchbox', { name: 'Command search query' });

  // Fuzzy: a misspelled query still matches, and the hit is flagged as fuzzy.
  await input.fill('meridan');
  const fuzzyHit = palette.getByRole('button', { name: /Meridian ledger reconciliation/ });
  await expect(fuzzyHit).toBeVisible();
  await expect(fuzzyHit.getByText(/fuzzy match/)).toBeVisible();

  // cat: filters strictly by category.
  await input.fill('cat:reference');
  await expect(palette.getByRole('button', { name: new RegExp(WELCOME_TITLE) })).toBeVisible();
  await expect(
    palette.getByRole('button', { name: /Meridian ledger reconciliation/ })
  ).toHaveCount(0);

  await input.fill('cat:uncategorized');
  await expect(palette.getByRole('button', { name: /Meridian ledger reconciliation/ })).toBeVisible();
  await expect(palette.getByRole('button', { name: new RegExp(WELCOME_TITLE) })).toHaveCount(0);

  // is:pinned keeps only pinned notes (the Welcome note ships pinned).
  await input.fill('is:pinned');
  await expect(palette.getByRole('button', { name: new RegExp(WELCOME_TITLE) })).toBeVisible();
  await expect(
    palette.getByRole('button', { name: /Meridian ledger reconciliation/ })
  ).toHaveCount(0);

  // Enter opens the active hit in the workspace editor.
  await input.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.getByRole('textbox', { name: 'Note title' })).toHaveValue(WELCOME_TITLE);
});

test('PQ Vault ML-KEM-768 seal and Starknet Merkle tamper verification flow', async ({ page }) => {
  await openFreshWorkspace(page);
  const nav = workspaceNav(page);

  // Wait for the local FIPS 203 keypair to finish initializing before sealing.
  await nav.getByRole('button', { name: /PQ Vault/ }).click();
  await expect(page.getByText('Active Key ID', { exact: true })).toBeVisible();
  await expect(page.getByText(/kem768_/)).toBeVisible();

  // Open the Welcome note and seal it from the editor action bar.
  await nav.getByRole('button', { name: /All Notes/ }).click();
  await noteStream(page).getByRole('button', { name: new RegExp(WELCOME_TITLE) }).click();

  await page.getByRole('button', { name: 'Encrypt with PQ Seal', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Re-encrypt with PQ Seal', exact: true })
  ).toBeVisible();
  await expect(
    page.getByText('Note sealed locally with ML-KEM-768 + AES-256-GCM', { exact: true })
  ).toBeVisible();

  // Anchor the sealed note digest into a Starknet Merkle batch (Plain Words review gate).
  await nav.getByRole('button', { name: /PQ Vault/ }).click();
  const anchorButton = page.getByRole('button', {
    name: 'Anchor Starknet Merkle Batch',
    exact: true,
  });
  await expect(anchorButton).toBeEnabled();
  await anchorButton.click();
  await expect(
    page.getByRole('heading', { name: /Plain Words Transaction Review/ })
  ).toBeVisible();
  await page.getByRole('button', { name: /Approve & Sign Anchor/ }).click();

  // The interactive verifier appears once the batch is anchored. The anchor step waits on
  // a live Sepolia status fetch server-side, so allow generous time when offline.
  const verifyButton = page.getByRole('button', { name: 'Verify Inclusion Proof', exact: true });
  await expect(verifyButton).toBeVisible({ timeout: 60_000 });

  await verifyButton.click();
  await expect(
    page.getByRole('status').filter({ hasText: `Verified: "${WELCOME_TITLE}"` })
  ).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: /SLH-DSA post-quantum signature verified/ })
  ).toBeVisible();

  // A single-bit content change must break the Merkle inclusion proof.
  await page.getByRole('button', { name: /Simulate 1-Bit Tamper/ }).click();
  await expect(
    page.getByRole('status').filter({ hasText: `Tamper Detected on "${WELCOME_TITLE}"` })
  ).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: /Integrity mismatch detected/ })
  ).toBeVisible();
});

test('analyze while signed out opens AiSetupDialog with BYOK/BYOP and Cosmaxis Managed paths, no raw OMNIROUTE_API_KEY errors', async ({
  page,
}) => {
  await openFreshWorkspace(page);

  await workspaceNav(page).getByRole('button', { name: /All Notes/ }).click();
  await noteStream(page).getByRole('button', { name: new RegExp(WELCOME_TITLE) }).click();

  await page.getByRole('button', { name: 'AI Review', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Connect Your AI Engine' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Sign in to analyze this note', { exact: true })).toBeVisible();

  // Path 1: Bring Your Own Provider (BYOK / BYOP).
  await expect(
    dialog.getByRole('heading', { name: 'Bring Your Own Provider', exact: true })
  ).toBeVisible();
  await expect(dialog.getByText(/BYOK \/ BYOP/)).toBeVisible();
  for (const provider of ['OpenAI', 'Anthropic', 'OpenRouter', 'Custom BYOP']) {
    await expect(dialog.getByRole('button', { name: provider, exact: true })).toBeVisible();
  }

  // Path 2: Cosmaxis Managed Infrastructure.
  await expect(
    dialog.getByRole('heading', { name: 'Cosmaxis Infra', exact: true })
  ).toBeVisible();
  await expect(dialog.getByText(/Managed OmniRoute & Gemini/)).toBeVisible();
  await expect(dialog.getByText('Cosmaxis OmniRoute', { exact: true })).toBeVisible();

  // Signed out: both paths offer Google sign-in rather than any key prompt for OmniRoute.
  await expect(
    dialog.getByRole('button', { name: 'Sign in with Google to Connect AI', exact: true })
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Sign in with Google', exact: true })
  ).toBeVisible();

  // Zero raw OMNIROUTE_API_KEY error strings anywhere in the dialog or the page.
  await expect(dialog.getByText(/OMNIROUTE_API_KEY/)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('OMNIROUTE_API_KEY');
  await expect(dialog.getByLabel(/omniroute/i)).toHaveCount(0);
});
