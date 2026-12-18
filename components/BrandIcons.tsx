import React from 'react';
import {
  BookMarked,
  CalendarClock,
  Code2,
  FolderInput,
  Lightbulb,
  ListChecks,
  Network,
  Terminal,
} from 'lucide-react';
import { AiProviderId, NoteCategory } from '../types';

interface IconProps {
  className?: string;
  size?: number;
}

/** Cosmaxis official lattice-diamond brand mark */
export const CosmaxisLogo: React.FC<IconProps> = ({ className = '', size = 20 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.6" />
    <path
      d="M12 5.5L17.5 12L12 18.5L6.5 12L12 5.5Z"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    />
    <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    <path d="M12 5.5V9.8M12 14.2V18.5M6.5 12H9.8M14.2 12H17.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);

/** Official 4-color Google "G" mark */
export const GoogleLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#4285F4"
      d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
    />
    <path
      fill="#34A853"
      d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
    />
    <path
      fill="#FBBC05"
      d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 000 10.76l3.98-3.09z"
    />
    <path
      fill="#EA4335"
      d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
    />
  </svg>
);

/** Official Starknet (STRK) constellation emblem */
export const StarknetLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <circle cx="12" cy="12" r="10.2" stroke="currentColor" strokeWidth="1.6" fill="currentColor" fillOpacity="0.12" />
    <path
      d="M6.2 15.2C8.3 11.2 13.8 13.6 17.8 8.8"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <path
      d="M9 6.8L9.6 8.3L11.1 8.9L9.6 9.5L9 11L8.4 9.5L6.9 8.9L8.4 8.3L9 6.8Z"
      fill="currentColor"
    />
    <circle cx="16.2" cy="15.3" r="1.4" fill="currentColor" />
  </svg>
);

/** Official Gemini 4-point star emblem */
export const GeminiLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => {
  const gradId = React.useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M12 2C12.7 7.6 16.4 11.3 22 12C16.4 12.7 12.7 16.4 12 22C11.3 16.4 7.6 12.7 2 12C7.6 11.3 11.3 7.6 12 2Z"
        fill={`url(#${gradId})`}
      />
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop stopColor="#8EBFF6" />
          <stop offset="0.55" stopColor="#5B9DF9" />
          <stop offset="1" stopColor="#A78BFA" />
        </linearGradient>
      </defs>
    </svg>
  );
};

/** Official OpenAI geometric knot emblem */
export const OpenAiLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M12 3.5a4.2 4.2 0 0 1 3.7 2.2 4.2 4.2 0 0 1 3.9 5.5 4.2 4.2 0 0 1-1.6 5.6 4.2 4.2 0 0 1-6 2.8 4.2 4.2 0 0 1-5.8-1.7 4.2 4.2 0 0 1-1.9-5.8 4.2 4.2 0 0 1 3.9-6.2A4.2 4.2 0 0 1 12 3.5Z"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
    <path
      d="M12 7.5L15.9 9.75V14.25L12 16.5L8.1 14.25V9.75L12 7.5Z"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
  </svg>
);

/** Official Anthropic angled A emblem */
export const AnthropicLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M14.3 5H17L21.5 19H18.6L14.3 5ZM7.2 5H9.9L14.4 19H11.5L10.6 16H6.5L5.6 19H2.7L7.2 5ZM9.9 13.6L8.55 9.1L7.2 13.6H9.9Z"
      fill="currentColor"
    />
  </svg>
);

/** OpenRouter routing node emblem */
export const OpenRouterLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <circle cx="5.5" cy="12" r="2.2" stroke="currentColor" strokeWidth="1.6" />
    <circle cx="18.5" cy="6.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
    <circle cx="18.5" cy="17.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
    <path d="M7.7 12H12L16.4 7.5M12 12L16.4 16.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

/** Cosmaxis OmniRoute neural gateway emblem */
export const OmniRouteLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect x="2.5" y="2.5" width="19" height="19" rx="5" stroke="#8ebff6" strokeWidth="1.6" fill="#8ebff6" fillOpacity="0.12" />
    <circle cx="7.5" cy="12" r="2" fill="#8ebff6" />
    <circle cx="16.5" cy="7.5" r="1.8" fill="#80c99f" />
    <circle cx="16.5" cy="16.5" r="1.8" fill="#a78bfa" />
    <path d="M9.5 12H12.5L15 8.8M12.5 12L15 15.2" stroke="#8ebff6" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** Official Rust gear mark */
export const RustLogo: React.FC<IconProps> = ({ className = '', size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <circle cx="12" cy="12" r="7.5" stroke="currentColor" strokeWidth="1.7" strokeDasharray="3.2 1.8" />
    <path d="M9 15.5V8.5H13C14.3 8.5 15 9.3 15 10.4C15 11.4 14.3 12.1 13.1 12.2L15.2 15.5M9 12.2H12.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** Official Apple mark */
export const AppleLogo: React.FC<IconProps> = ({ className = '', size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
  </svg>
);

/** Official Android mark */
export const AndroidLogo: React.FC<IconProps> = ({ className = '', size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.29-.15-.65-.06-.83.22l-1.88 3.24a11.463 11.463 0 00-8.94 0L5.65 5.67c-.19-.28-.54-.37-.83-.22-.3.16-.42.54-.26.85L6.4 9.48A10.78 10.78 0 001 18h22a10.78 10.78 0 00-5.4-8.52zM7 15.25a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5zm10 0a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z" />
  </svg>
);

/** Official Windows mark */
export const WindowsLogo: React.FC<IconProps> = ({ className = '', size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M3 5.55L10.35 4.5V11.6H3V5.55ZM11.35 4.35L21 3V11.6H11.35V4.35ZM3 12.55H10.35V19.65L3 18.6V12.55ZM11.35 12.55H21V21L11.35 19.8V12.55Z" />
  </svg>
);

/** Official Linux terminal penguin/kernel mark */
export const LinuxLogo: React.FC<IconProps> = ({ className = '', size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M12 3C9.6 3 8.5 5 8.5 7.4C8.5 9.2 7 11.4 6.5 14.3C6.1 16.8 7.5 19 9.5 19.5M12 3C14.4 3 15.5 5 15.5 7.4C15.5 9.2 17 11.4 17.5 14.3C17.9 16.8 16.5 19 14.5 19.5"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    />
    <circle cx="10.4" cy="6.8" r="0.9" fill="currentColor" />
    <circle cx="13.6" cy="6.8" r="0.9" fill="currentColor" />
    <path d="M10.5 9.2L12 10.2L13.5 9.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M8.5 20H15.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

export const CliLogo: React.FC<IconProps> = ({ className = '', size = 15 }) => (
  <Terminal size={size} className={className} />
);

/** Custom OpenAI-compatible BYOP server mark */
export const CustomByopLogo: React.FC<IconProps> = ({ className = '', size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="4" width="18" height="6" rx="2" stroke="#80c99f" strokeWidth="1.6" />
    <rect x="3" y="14" width="18" height="6" rx="2" stroke="#8ebff6" strokeWidth="1.6" />
    <circle cx="7" cy="7" r="1" fill="#80c99f" />
    <circle cx="7" cy="17" r="1" fill="#8ebff6" />
    <path d="M12 10V14" stroke="#8ebff6" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const ProviderLogo: React.FC<{ provider: AiProviderId; size?: number; className?: string }> = ({
  provider,
  size = 18,
  className = '',
}) => {
  switch (provider) {
    case 'cosmaxis_gemini':
      return <GeminiLogo size={size} className={className} />;
    case 'cosmaxis_omniroute':
      return <OmniRouteLogo size={size} className={className} />;
    case 'openai':
      return <OpenAiLogo size={size} className={className} />;
    case 'anthropic':
      return <AnthropicLogo size={size} className={className} />;
    case 'openrouter':
      return <OpenRouterLogo size={size} className={className} />;
    case 'custom_byop':
      return <CustomByopLogo size={size} className={className} />;
  }
};

export const CATEGORY_STYLE_META: Record<
  NoteCategory,
  { colorClass: string; bgTintClass: string; shortDesc: string }
> = {
  [NoteCategory.ARCHITECTURE]: {
    colorClass: 'text-[#8ebff6]',
    bgTintClass: 'bg-[#8ebff6]/12',
    shortDesc: 'Systems, gateways & specs',
  },
  [NoteCategory.TASKS]: {
    colorClass: 'text-[#80c99f]',
    bgTintClass: 'bg-[#80c99f]/12',
    shortDesc: 'Checklists & action items',
  },
  [NoteCategory.IDEAS]: {
    colorClass: 'text-[#e8ba72]',
    bgTintClass: 'bg-[#e8ba72]/12',
    shortDesc: 'Concepts & exploration',
  },
  [NoteCategory.CODE]: {
    colorClass: 'text-[#a78bfa]',
    bgTintClass: 'bg-[#a78bfa]/12',
    shortDesc: 'Snippets, Rust & APIs',
  },
  [NoteCategory.MEETINGS]: {
    colorClass: 'text-[#67e8f9]',
    bgTintClass: 'bg-[#67e8f9]/12',
    shortDesc: 'Syncs & decisions',
  },
  [NoteCategory.REFERENCE]: {
    colorClass: 'text-[#f472b6]',
    bgTintClass: 'bg-[#f472b6]/12',
    shortDesc: 'Docs, papers & guides',
  },
  [NoteCategory.UNCATEGORIZED]: {
    colorClass: 'text-[#e37e7c]',
    bgTintClass: 'bg-[#e37e7c]/12',
    shortDesc: 'Raw drafts awaiting triage',
  },
};

export const CategoryIcon: React.FC<{
  category: NoteCategory;
  size?: number;
  className?: string;
  colored?: boolean;
}> = ({ category, size = 15, className = '', colored = true }) => {
  const color = colored ? CATEGORY_STYLE_META[category].colorClass : '';
  const cls = `shrink-0 ${color} ${className}`.trim();

  switch (category) {
    case NoteCategory.ARCHITECTURE:
      return <Network size={size} className={cls} />;
    case NoteCategory.TASKS:
      return <ListChecks size={size} className={cls} />;
    case NoteCategory.IDEAS:
      return <Lightbulb size={size} className={cls} />;
    case NoteCategory.CODE:
      return <Code2 size={size} className={cls} />;
    case NoteCategory.MEETINGS:
      return <CalendarClock size={size} className={cls} />;
    case NoteCategory.REFERENCE:
      return <BookMarked size={size} className={cls} />;
    case NoteCategory.UNCATEGORIZED:
    default:
      return <FolderInput size={size} className={cls} />;
  }
};
