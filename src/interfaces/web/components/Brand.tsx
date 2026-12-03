import { Network } from 'lucide-react';
import { SELFHOST_EDITION, SELFHOST_VERSION } from '../../../selfhost-version';

/** Repository shown by the header version badge. Override via REPO_URL at build time if forked elsewhere. */
const SOURCE_REPO_URL = 'https://github.com/RunWang925/uglink-nas-selfhost-cfworker';

interface BrandProps {
  compact?: boolean;
  /** Hide the version on the second line; used when a standalone version badge is rendered next to the brand. */
  hideVersion?: boolean;
}

export function Brand({ compact = false, hideVersion = false }: BrandProps) {
  return (
    <div className={`brand${compact ? ' brand--compact' : ''}`} aria-label="UGLINK Control">
      <span className="brand__mark" aria-hidden="true">
        <Network size={compact ? 18 : 21} strokeWidth={2.2} />
      </span>
      <span className="brand__copy">
        <strong>UGLINK {SELFHOST_EDITION}</strong>
        <span>{hideVersion ? 'CONTROL' : `CONTROL · ${SELFHOST_VERSION}`}</span>
      </span>
    </div>
  );
}

/** GitHub's Octocat mark. lucide-react dropped brand icons, so inline the official path. */
function GitHubIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/** Compact octocat + version badge rendered right after the brand, linking to the source repository. */
export function VersionBadge({ compact = false }: { compact?: boolean }) {
  return (
    <a
      className="version-badge"
      href={SOURCE_REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      title="查看源码仓库"
      aria-label={`版本 ${SELFHOST_VERSION}，打开源码仓库`}
    >
      <GitHubIcon size={compact ? 13 : 15} />
      <span>{SELFHOST_VERSION}</span>
    </a>
  );
}
