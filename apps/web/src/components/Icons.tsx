import type { SVGProps } from "react";
import shipyardMarkUrl from "../assets/shipyard-mark.png";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Base({ size = 16, children, className = "", ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function BrandMark({ size = 24, className = "" }: { size?: number; className?: string }) {
  return (
    <img
      src={shipyardMarkUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`shrink-0 object-contain ${className}`}
    />
  );
}

export const IconFloor = (p: IconProps) => <Base {...p}><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></Base>;
export const IconDiff = (p: IconProps) => <Base {...p}><path d="M12 3v18" /><path d="M5 8h4" /><path d="M7 6v4" /><path d="M15 16h4" /><rect x="3" y="3" width="18" height="18" rx="2" /></Base>;
export const IconFinance = (p: IconProps) => <Base {...p}><path d="M3 17l6-6 4 4 8-8" /><path d="M15 7h6v6" /></Base>;
export const IconProviders = (p: IconProps) => <Base {...p}><rect x="4" y="4" width="16" height="6" rx="1.5" /><rect x="4" y="14" width="16" height="6" rx="1.5" /><circle cx="8" cy="7" r="1" fill="currentColor" /><circle cx="8" cy="17" r="1" fill="currentColor" /></Base>;
export const IconShield = (p: IconProps) => <Base {...p}><path d="M12 3l7 3v6c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3z" /><path d="M9.5 12.2l1.8 1.8 3.6-3.8" /></Base>;
export const IconStudio = (p: IconProps) => <Base {...p}><path d="M12 3l2.2 5.3L20 10.5l-5.8 2.2L12 18l-2.2-5.3L4 10.5l5.8-2.2L12 3z" /></Base>;
export const IconFolder = (p: IconProps) => <Base {...p}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" /></Base>;
export const IconTerminal = (p: IconProps) => <Base {...p}><path d="M4 17l6-5-6-5" /><path d="M12 19h8" /></Base>;
export const IconRelay = (p: IconProps) => <Base {...p}><path d="M5 12h14" /><path d="M13 6l6 6-6 6" /></Base>;
export const IconPause = (p: IconProps) => <Base {...p}><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></Base>;
export const IconPlay = (p: IconProps) => <Base {...p}><polygon points="6 4 20 12 6 20 6 4" /></Base>;
export const IconStop = (p: IconProps) => <Base {...p}><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></Base>;
export const IconCheck = (p: IconProps) => <Base {...p}><path d="M20 6L9 17l-5-5" /></Base>;
export const IconX = (p: IconProps) => <Base {...p}><path d="M18 6L6 18" /><path d="M6 6l12 12" /></Base>;
export const IconSend = (p: IconProps) => <Base {...p}><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7z" /></Base>;
export const IconKeyboard = (p: IconProps) => <Base {...p}><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" /></Base>;
export const IconPlus = (p: IconProps) => <Base {...p}><path d="M12 5v14" /><path d="M5 12h14" /></Base>;
export const IconChevronDown = (p: IconProps) => <Base {...p}><path d="M6 9l6 6 6-6" /></Base>;
export const IconCopy = (p: IconProps) => <Base {...p}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Base>;
export const IconSpark = (p: IconProps) => <Base {...p}><path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z" /></Base>;
export const IconHome = (p: IconProps) => <Base {...p}><path d="M4 11.5 12 5l8 6.5" /><path d="M6 10v9h12v-9" /><path d="M10 19v-5h4v5" /></Base>;
export const IconRuns = (p: IconProps) => <Base {...p}><circle cx="6" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="12" r="2" /><path d="M8 6h3a3 3 0 0 1 3 3v0a3 3 0 0 0 2 2.8" /><path d="M8 18h3a3 3 0 0 0 3-3v0a3 3 0 0 1 2-2.8" /></Base>;
export const IconReview = (p: IconProps) => <Base {...p}><path d="M5 4h14v16H5z" /><path d="m9 12 2 2 4-4" /></Base>;
export const IconUsage = (p: IconProps) => <Base {...p}><path d="M4 18a8 8 0 1 1 16 0" /><path d="m12 18 4-5" /><path d="M4 18h16" /></Base>;
export const IconAgents = (p: IconProps) => <Base {...p}><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M10 10h4v4h-4z" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></Base>;
export const IconSettings = (p: IconProps) => <Base {...p}><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></Base>;
export const IconAsk = (p: IconProps) => <Base {...p}><path d="M5 5h14v10H10l-4 4v-4H5z" /><path d="M9 9h6M9 12h4" /></Base>;
export const IconMenu = (p: IconProps) => <Base {...p}><path d="M4 7h16M4 12h16M4 17h16" /></Base>;
export const IconMore = (p: IconProps) => <Base {...p}><circle cx="5" cy="12" r="1" fill="currentColor" /><circle cx="12" cy="12" r="1" fill="currentColor" /><circle cx="19" cy="12" r="1" fill="currentColor" /></Base>;
export const IconAlert = (p: IconProps) => <Base {...p}><path d="M12 4 2.5 20h19z" /><path d="M12 10v4" /><path d="M12 17h0" /></Base>;
export const IconClock = (p: IconProps) => <Base {...p}><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></Base>;
export const IconArrowRight = (p: IconProps) => <Base {...p}><path d="M5 12h14" /><path d="m13 6 6 6-6 6" /></Base>;
export const IconPin = (p: IconProps) => <Base {...p}><path d="M9 4h6l-1 5 3 3H7l3-3z" /><path d="M12 12v8" /></Base>;
export const IconDot = (p: IconProps) => <Base {...p}><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" /></Base>;
