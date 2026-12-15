import { t } from './i18n';

/** Direction of a folder overwrite operation; confirmations are tracked separately. */
export type OverwriteDirection = 'upload' | 'download';

/** Every operation that asks for confirmation; each has its own suppression flag. */
export type ConfirmDirection = OverwriteDirection | 'delete';

/** Caption of the "do it and stop asking" button for a direction. */
export function skipConfirmLabel(direction: ConfirmDirection): string {
  switch (direction) {
    case 'upload':
      return t("Upload & Don't Ask Again");
    case 'download':
      return t("Download & Don't Ask Again");
    case 'delete':
      return t("Delete & Don't Ask Again");
  }
}

/** Injected UI call: returns the caption of the clicked button, or undefined when cancelled. */
export type OverwritePrompt = (
  message: string,
  confirmLabel: string,
  skipLabel: string
) => Promise<string | undefined>;

/**
 * Per-window policy for upload / download / delete confirmations. Deliberately
 * in memory only: a new VS Code window (or a reload) creates a new instance
 * and asks again.
 */
export class OverwriteConfirmation {
  /** Shared by all directions: skipping any prompt stops all prompts this window. */
  private suppressed = false;

  suppressedFor(_direction: ConfirmDirection): boolean {
    return this.suppressed;
  }

  /**
   * Returns true when the operation may proceed. Choosing the skip button
   * performs this operation and suppresses upload, download and delete
   * confirmations for this window; choosing confirm performs it once;
   * anything else (cancel / dismiss) declines.
   */
  async confirm(
    direction: ConfirmDirection,
    message: string,
    confirmLabel: string,
    prompt: OverwritePrompt
  ): Promise<boolean> {
    if (this.suppressed) {
      return true;
    }
    const skipLabel = skipConfirmLabel(direction);
    const choice = await prompt(message, confirmLabel, skipLabel);
    if (choice === skipLabel) {
      this.suppressed = true;
      return true;
    }
    return choice === confirmLabel;
  }
}
