/**
 * Ketma-ket ko'plab ovozli xabar yoki katta videolar yuborilganda
 * server xotirasi va AI rate-limit to'lib qolmasligi uchun Aqlli Navbat Tizimi.
 */
export class TaskQueue {
  constructor(concurrency = 2) {
    this.concurrency = concurrency;
    this.running = 0;
    this.queue = [];
  }

  get pendingCount() {
    return this.queue.length;
  }

  enqueue(taskFn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ taskFn, resolve, reject });
      this._next();
    });
  }

  async _next() {
    if (this.running >= this.concurrency || this.queue.length === 0) {
      return;
    }

    this.running++;
    const { taskFn, resolve, reject } = this.queue.shift();

    try {
      const res = await taskFn();
      resolve(res);
    } catch (err) {
      reject(err);
    } finally {
      this.running--;
      this._next();
    }
  }
}

export const mediaQueue = new TaskQueue(2);
