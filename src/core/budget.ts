const today = (): string => new Date().toISOString().slice(0, 10);

/** What was spent on one UTC day, as the store keeps it. */
export interface DailySpend {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  spentUsd: number;
}

/**
 * Where the day's spending is kept. The worker uses the backend (`/api/v2/bot/spend`), so every worker
 * and every restart share one total; `MemorySpendStore` serves local runs and tests.
 */
export interface SpendStore {
  today(): Promise<DailySpend>;
  add(usd: number): Promise<DailySpend>;
}

/** Keeps the day's total in this process only. */
export class MemorySpendStore implements SpendStore {
  private day = today();
  private spent = 0;

  async today(): Promise<DailySpend> {
    this.roll();
    return { day: this.day, spentUsd: this.spent };
  }

  async add(usd: number): Promise<DailySpend> {
    this.roll();
    this.spent += usd;
    return { day: this.day, spentUsd: this.spent };
  }

  private roll(): void {
    const now = today();
    if (now !== this.day) {
      this.day = now;
      this.spent = 0;
    }
  }
}

/**
 * Daily spending limit in USD, shared by every repository the app serves. 0 means unlimited.
 * Costs are estimates from list prices (see `@/llm/models`).
 */
export class SpendBudget {
  constructor(
    private readonly dailyLimitUsd: number,
    private readonly store: SpendStore = new MemorySpendStore(),
  ) {}

  async canSpend(): Promise<boolean> {
    if (this.dailyLimitUsd === 0) return true;
    return (await this.store.today()).spentUsd < this.dailyLimitUsd;
  }

  async record(usd: number): Promise<void> {
    if (usd > 0) await this.store.add(usd);
  }

  /** Share of today's limit already spent (0 when unlimited). */
  async pressure(): Promise<number> {
    if (this.dailyLimitUsd === 0) return 0;
    return (await this.store.today()).spentUsd / this.dailyLimitUsd;
  }

  async spentToday(): Promise<number> {
    return (await this.store.today()).spentUsd;
  }
}
