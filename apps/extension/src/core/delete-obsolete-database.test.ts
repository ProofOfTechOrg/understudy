import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteObsoleteDatabase } from "./delete-obsolete-database";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("deleteObsoleteDatabase", () => {
  it("requests deletion of exactly the obsolete database once", () => {
    const deleteDatabase = vi.fn(() => ({}));
    vi.stubGlobal("indexedDB", { deleteDatabase });

    deleteObsoleteDatabase();

    expect(deleteDatabase.mock.calls).toEqual([["understudy-payment-card-vault"]]);
  });

  it("logs a synchronous deletion failure without throwing into startup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deleteDatabase = vi.fn(() => {
      throw new Error("IndexedDB unavailable");
    });
    vi.stubGlobal("indexedDB", { deleteDatabase });

    deleteObsoleteDatabase();

    expect(warn.mock.calls).toEqual([[expect.stringContaining("failed")]]);
  });

  it.each([
    ["onerror", "failed"],
    ["onblocked", "blocked"],
  ] as const)("handles %s without retrying on the same start", (handler, status) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request: { onerror?: () => void; onblocked?: () => void } = {};
    const deleteDatabase = vi.fn(() => request);
    vi.stubGlobal("indexedDB", { deleteDatabase });

    deleteObsoleteDatabase();
    request[handler]?.();

    expect(warn.mock.calls).toEqual([[expect.stringContaining(status)]]);
    expect(deleteDatabase).toHaveBeenCalledOnce();
  });
});
