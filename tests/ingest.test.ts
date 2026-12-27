import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtsPosting, Target } from "../src/ats/types.js";

// Hold every ATS fetch open until we release it, so the first run stays in flight.
let release: () => void = () => undefined;
const gate = new Promise<void>((resolve) => {
  release = resolve;
});

vi.mock("../src/ats/index.js", () => ({
  fetchCompanyPostings: vi.fn(async () => {
    await gate;
    return [];
  }),
}));

const { runIngest, isIngestRunning, IngestInProgressError } = await import("../src/ingest.js");

describe("runIngest re-entrancy lock", () => {
  it("rejects an overlapping run and releases the lock when the first finishes", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const first = runIngest({ corpusPath: ":memory:", concurrency: 2 });
      expect(isIngestRunning()).toBe(true);

      await expect(runIngest({ corpusPath: ":memory:" })).rejects.toBeInstanceOf(IngestInProgressError);

      release();
      const summary = await first;
      expect(summary.failed).toBe(0);
      expect(isIngestRunning()).toBe(false);
    } finally {
      stdout.mockRestore();
    }
  });
});

describe("scrape sanity guard env configuration", () => {
  const TARGET: Target = { company: "Acme", provider: "greenhouse", boardId: "acme", industry: "saas" };
  const many = (n: number): AtsPosting[] =>
    Array.from({ length: n }, (_, i) => ({
      externalId: `r${i}`,
      title: "Engineer",
      department: "engineering",
      location: "Remote",
      remote: true,
      postedAt: null,
      url: `https://acme.example/r${i}`,
    }));

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses SCRAPE_MIN_PRIOR and SCRAPE_MIN_RETAINED_RATIO from the environment", async () => {
    vi.stubEnv("SCRAPE_MIN_PRIOR", "5");
    vi.stubEnv("SCRAPE_MIN_RETAINED_RATIO", "0.8");
    vi.resetModules(); // thresholds are resolved at module load
    const mod = await import("../src/store/corpus.js");

    expect(mod.MASS_CLOSE_MIN_PRIOR).toBe(5);
    expect(mod.MIN_RETAINED_RATIO).toBe(0.8);
    // With defaults (10 / 0.5) a 5-role board is too small for the ratio check;
    // with env values it applies: 3 < 5 * 0.8, 4 is not.
    expect(mod.isSuspiciousScrape(5, 3)).toBe(true);
    expect(mod.isSuspiciousScrape(5, 4)).toBe(false);

    const corpus = new mod.Corpus(":memory:");
    corpus.ingestCompany(TARGET, many(5), new Date("2026-06-01T00:00:00Z"));
    expect(() => corpus.ingestCompany(TARGET, many(3), new Date("2026-06-02T00:00:00Z"))).toThrow(
      mod.ScrapeSanityError
    );
    expect(corpus.ingestCompany(TARGET, many(4), new Date("2026-06-03T00:00:00Z")).closed).toBe(1);
    corpus.close();
  });

  it("falls back to defaults with a warning for invalid values", async () => {
    const { resolveScrapeGuardConfig } = await import("../src/store/corpus.js");
    const cfg = resolveScrapeGuardConfig({ SCRAPE_MIN_PRIOR: "-3", SCRAPE_MIN_RETAINED_RATIO: "abc" });
    expect(cfg.minPrior).toBe(10);
    expect(cfg.minRetainedRatio).toBe(0.5);
    expect(cfg.warnings).toHaveLength(2);

    expect(resolveScrapeGuardConfig({ SCRAPE_MIN_RETAINED_RATIO: "1.5" }).minRetainedRatio).toBe(0.5);
    expect(resolveScrapeGuardConfig({}).warnings).toEqual([]);
  });
});
