/**
 * Open a ready ProxMate IDE in its pop-out window.
 *
 * Browsers only allow `window.open` close to the user's click, so the (named)
 * window is opened blank FIRST, synchronously, and only then is the install
 * checked and the IDE's address fetched (with a separate IDE origin it carries a
 * one-use ticket). An install from an older ProxMate has no per-VM guest
 * credential and the proxy won't open it: the blank window is closed and the
 * caller reinstalls. "blocked" means the browser refused both attempts, so the
 * caller can offer a button that opens it from a fresh click; "failed" means the
 * address could not be fetched.
 *
 * The IDE page is served by the guest, so the window's link back to the
 * dashboard (`window.opener`) is cut before it navigates there.
 */
export async function openReadyIde(opts: {
  /** Opens (or reuses) the IDE's named window at `url`. */
  open: (url: string) => Window | null;
  /** The address to open the IDE at. */
  resolveUrl: () => Promise<string>;
  /** True when the install must be reinstalled before it can open. */
  checkReinstall: () => Promise<boolean>;
}): Promise<"opened" | "reinstall" | "blocked" | "failed"> {
  const win = opts.open("about:blank");
  severOpener(win);
  const reinstall = await opts.checkReinstall().catch(() => false);
  if (reinstall) {
    win?.close();
    return "reinstall";
  }
  let url: string;
  try {
    url = await opts.resolveUrl();
  } catch {
    win?.close();
    return "failed";
  }
  if (win) {
    win.location.href = url;
    return "opened";
  }
  const retry = opts.open(url);
  severOpener(retry);
  return retry ? "opened" : "blocked";
}

function severOpener(win: Window | null): void {
  if (!win) return;
  try {
    win.opener = null;
  } catch {
    /* a window we can no longer reach */
  }
}
