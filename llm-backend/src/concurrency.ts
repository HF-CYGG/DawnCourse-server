/**
 * 文件说明：修复编排用的轻量并发原语。
 *
 * 修复链路里有两处需要限流：
 * - 全局同时运行的修复作业数（避免多个 issue 一起打爆模型与沙箱）；
 * - 单个作业内并发执行的样本数（此前是 for...of 串行，10 个样本要串十次沙箱往返）。
 * 两者都只需要进程内信号量，没必要为此引入依赖。
 */

export class Semaphore {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  /** 当前占用数，用于可观测与「超限则排队」的判断。 */
  get inFlight(): number {
    return this.active;
  }

  /** 不阻塞地尝试占用一个名额，拿不到返回 null。 */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.limit) return null;
    this.active += 1;
    return this.buildRelease();
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return this.buildRelease();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    return this.buildRelease();
  }

  private buildRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    };
  }
}

/**
 * 限流并发映射，保持输入顺序。
 *
 * 与 Promise.all 的区别是同时在跑的任务数受 limit 约束；与串行的区别是不必等前一个跑完。
 */
export async function mapWithLimit<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  const size = Math.max(1, Math.floor(limit));
  let cursor = 0;

  async function drain(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(size, items.length) }, () => drain()));
  return results;
}
