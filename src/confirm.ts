import { t } from './i18n';

/** Direction of an overwrite operation; confirmations are tracked separately. */
export type OverwriteDirection = 'upload' | 'download';

/** Extra button shown next to the overwrite / cancel buttons. */
export const SKIP_CONFIRM_LABEL = t("Overwrite & Don't Ask Again");

/** Injected UI call: returns the caption of the clicked button, or undefined when cancelled. */
export type OverwritePrompt = (
  message: string,
  confirmLabel: string,
  skipLabel: string
) => Promise<string | undefined>;

/**
 * Per-window policy for overwrite confirmations. Deliberately in memory only:
 * a new VS Code window (or a reload) creates a new instance and asks again.
 */
export class OverwriteConfirmation {
  private readonly suppressed: Record<OverwriteDirection, boolean> = {
    upload: false,
    download: false,
  };

  suppressedFor(direction: OverwriteDirection): boolean {
    return this.suppressed[direction];
  }

  /**
   * Returns true when the operation may proceed. Choosing the skip button
   * performs this operation and suppresses the same direction for this window;
   * choosing confirm performs it once; anything else (cancel / dismiss) declines.
   */
  async confirm(
    direction: OverwriteDirection,
    message: string,
    confirmLabel: string,
    prompt: OverwritePrompt
  ): Promise<boolean> {
    if (this.suppressed[direction]) {
      return true;
    }
    const choice = await prompt(message, confirmLabel, SKIP_CONFIRM_LABEL);
    if (choice === SKIP_CONFIRM_LABEL) {
      this.suppressed[direction] = true;
      return true;
    }
    return choice === confirmLabel;
  }
}
