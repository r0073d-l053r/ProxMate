import { describe, it, expect, vi } from "vitest";
import { openReadyIde } from "./ide-open";

function fakeWindow() {
  return { location: { href: "about:blank" }, close: vi.fn(), opener: {} as unknown } as unknown as Window & { close: ReturnType<typeof vi.fn> };
}

describe("openReadyIde", () => {
  it("opens the window before awaiting the status check (keeps the click's popup permission)", async () => {
    const order: string[] = [];
    const w = fakeWindow();
    const open = vi.fn(() => {
      order.push("open");
      return w;
    });
    const check = vi.fn(async () => {
      order.push("check");
      return false;
    });
    const p = openReadyIde({ open, resolveUrl: async () => "/api/ide/vm1/proxy/", checkReinstall: check });
    expect(order).toEqual(["open", "check"]);
    expect(await p).toBe("opened");
    expect(w.location.href).toBe("/api/ide/vm1/proxy/");
  });

  it("closes the blank window and reports a reinstall when the install is out of date", async () => {
    const w = fakeWindow();
    const r = await openReadyIde({ open: () => w, resolveUrl: async () => "/x/", checkReinstall: async () => true });
    expect(r).toBe("reinstall");
    expect(w.close).toHaveBeenCalled();
    expect(w.location.href).toBe("about:blank");
  });

  it("still opens the IDE if the status check fails", async () => {
    const w = fakeWindow();
    const r = await openReadyIde({
      open: () => w,
      resolveUrl: async () => "/x/",
      checkReinstall: async () => {
        throw new Error("network");
      },
    });
    expect(r).toBe("opened");
    expect(w.location.href).toBe("/x/");
  });

  it("reports blocked when the browser refuses both the blank window and the retry", async () => {
    const open = vi.fn(() => null);
    const r = await openReadyIde({ open, resolveUrl: async () => "/x/", checkReinstall: async () => false });
    expect(r).toBe("blocked");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("cuts the window's link back to the dashboard before it loads the guest page", async () => {
    const w = fakeWindow();
    await openReadyIde({ open: () => w, resolveUrl: async () => "/x/", checkReinstall: async () => false });
    expect(w.opener).toBeNull();
  });

  it("opens the address it is given, such as a separate IDE origin with a ticket", async () => {
    const w = fakeWindow();
    const order: string[] = [];
    const r = await openReadyIde({
      open: () => {
        order.push("open");
        return w;
      },
      resolveUrl: async () => {
        order.push("resolve");
        return "https://ide.example.net/api/ide/vm1/proxy/?pm_ide_ticket=t";
      },
      checkReinstall: async () => false,
    });
    expect(r).toBe("opened");
    expect(order).toEqual(["open", "resolve"]);
    expect(w.location.href).toBe("https://ide.example.net/api/ide/vm1/proxy/?pm_ide_ticket=t");
  });

  it("closes the blank window and reports failed when the address can't be fetched", async () => {
    const w = fakeWindow();
    const r = await openReadyIde({
      open: () => w,
      resolveUrl: async () => {
        throw new Error("403");
      },
      checkReinstall: async () => false,
    });
    expect(r).toBe("failed");
    expect(w.close).toHaveBeenCalled();
    expect(w.location.href).toBe("about:blank");
  });
});
