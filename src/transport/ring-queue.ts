/** Bounded FIFO queue with amortized O(1) enqueue and O(1) dequeue. */
export class RingQueue<T> {
  #items: Array<T | undefined>;
  #head = 0;
  #size = 0;

  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('capacity must be a positive safe integer');
    }

    this.#items = new Array<T | undefined>(Math.min(capacity, 16));
  }

  get size(): number {
    return this.#size;
  }

  get empty(): boolean {
    return this.#size === 0;
  }

  get full(): boolean {
    return this.#size === this.capacity;
  }

  peek(): T | undefined {
    return this.#size === 0 ? undefined : this.#items[this.#head];
  }

  push(value: T): boolean {
    if (this.full) {
      return false;
    }

    if (this.#size === this.#items.length) {
      this.#grow();
    }

    let index = this.#head + this.#size;

    if (index >= this.#items.length) {
      index -= this.#items.length;
    }

    this.#items[index] = value;
    this.#size += 1;

    return true;
  }

  shift(): T | undefined {
    if (this.#size === 0) {
      return undefined;
    }

    const value = this.#items[this.#head];

    this.#items[this.#head] = undefined;
    this.#head += 1;

    if (this.#head === this.#items.length) {
      this.#head = 0;
    }

    this.#size -= 1;

    return value;
  }

  clear(): void {
    this.#items.fill(undefined);
    this.#head = 0;
    this.#size = 0;
  }

  #grow(): void {
    const nextCapacity = Math.min(this.capacity, this.#items.length * 2, 0xffff_ffff);

    if (nextCapacity <= this.#items.length) {
      throw new RangeError('Queue capacity exceeds the maximum JavaScript array length');
    }

    const next = new Array<T | undefined>(nextCapacity);

    for (let index = 0; index < this.#size; index += 1) {
      let source = this.#head + index;

      if (source >= this.#items.length) {
        source -= this.#items.length;
      }

      next[index] = this.#items[source];
    }

    this.#items = next;
    this.#head = 0;
  }
}
