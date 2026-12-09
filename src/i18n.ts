type FormatArg = string | number | boolean;

interface VscodeL10n {
  t(message: string, ...args: FormatArg[]): string;
}

let cachedL10n: VscodeL10n | null | undefined;

function getVscodeL10n(): VscodeL10n | undefined {
  if (cachedL10n === undefined) {
    try {
      // Loaded dynamically so standalone Node tests can import modules without the VS Code host.
      const vscode = require('vscode') as { l10n?: VscodeL10n };
      cachedL10n = typeof vscode?.l10n?.t === 'function' ? vscode.l10n : null;
    } catch {
      cachedL10n = null;
    }
  }
  return cachedL10n ?? undefined;
}

/** Formats a localized string via `vscode.l10n.t` when running inside VS Code. */
export function t(message: string, ...args: FormatArg[]): string {
  const l10n = getVscodeL10n();
  if (l10n) {
    return l10n.t(message, ...args);
  }
  if (args.length === 0) {
    return message;
  }
  return message.replace(/\{(\d+)\}/g, (match, index) => {
    const idx = Number(index);
    return idx < args.length ? String(args[idx]) : match;
  });
}
