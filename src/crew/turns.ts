/** A turn does at most one ready unit. An idle lane yields; an error still consumes its turn. */
export class Turns {
  private next = 0;

  async run(units: readonly (() => Promise<boolean>)[]): Promise<boolean> {
    for (let i = 0; i < units.length; i++) {
      const unit = units[this.next]!;
      this.next = (this.next + 1) % units.length;
      if (await unit()) return true;
    }
    return false;
  }
}
