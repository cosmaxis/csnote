# Cosmaxis Lattis — Firestore Security Specification

## Data Invariants
1. **PII Isolation (`/users/{userId}`)**: A user profile containing email and display name can ONLY be read, created, or updated by `request.auth.uid == userId` with `email_verified == true`.
2. **Owner-Bound Subcollection (`/users/{userId}/notes/{noteId}`)**: Notes inside `/users/{userId}/notes` require `request.auth.uid == userId`, `incoming().ownerId == userId`, and parent user document existence (`exists(/databases/$(database)/documents/users/$(userId))`).
3. **OTP-Encrypted Shares (`/shared_notes/{shareId}`)**: Only authenticated verified owners can create or delete their own share envelopes (`ownerId == request.auth.uid`). `list` queries are strictly bound to `resource.data.ownerId == request.auth.uid`. Direct `get` by unguessable `shareId` returns only AES-256-GCM ciphertext (unreadable without the 6-digit OTP).
4. **Strict Schema & Immutability**: Every write validates exact required/allowed keys (`hasAll` + `hasOnly`), string length bounds, bounded `tags` array (`<= 10`), `request.time` timestamps, and immutable `ownerId`/`createdAt`.

## Dirty Dozen Adversarial Payloads (All Must Fail with PERMISSION_DENIED)
1. Unauthenticated read of `/users/alice` (PII leak).
2. Authenticated Bob reading `/users/alice` (Cross-user PII leak).
3. Unverified email user creating `/users/bob` (`email_verified == false`).
4. Shadow field injection `{ ...validProfile, isAdmin: true }` on `/users/alice`.
5. Spoofed `ownerId` creating `/users/alice/notes/n1` with `ownerId: "bob"`.
6. Oversized document ID poisoning (> 128 chars or special characters).
7. Oversized `content` string (> 50,000 chars) Denial-of-Wallet attack.
8. Unbounded `tags` array (> 10 elements) or non-string first element `[123]`.
9. Client-forged `createdAt` timestamp not equal to `request.time`.
10. Modifying immutable `ownerId` or `createdAt` during note update.
11. Listing `/shared_notes` without filtering to `ownerId == request.auth.uid`.
12. Deleting another user's `/shared_notes/{shareId}` document.
