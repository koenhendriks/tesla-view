/** A touch gesture must finish as a tap twice on the same, unchanged action. */
export class TouchActivation {
  static readonly interval = 650;
  private gesture?: { id: number; key: string; action: string; x: number; y: number; time: number };
  private pending?: { key: string; action: string; x: number; y: number; time: number };
  begin(id: number, key: string, action: string, x: number, y: number, time: number) {
    if (this.gesture) { this.cancel(); return; }
    if (this.pending?.key !== key || this.pending?.action !== action) this.pending = undefined;
    this.gesture = { id, key, action, x, y, time };
  }
  move(id: number, x: number, y: number) {
    const g = this.gesture;
    if (g?.id === id && Math.hypot(x - g.x, y - g.y) > 10) this.cancel();
  }
  end(id: number, action: string, x: number, y: number, time: number): 'ignore' | 'armed' | 'activate' {
    this.move(id, x, y);
    const g = this.gesture;
    this.gesture = undefined;
    if (!g || g.id !== id || g.action !== action || time - g.time > 500) {
      this.pending = undefined; return 'ignore';
    }
    const p = this.pending;
    if (p && p.key === g.key && p.action === action && time - p.time <= TouchActivation.interval && Math.hypot(x - p.x, y - p.y) <= 30) {
      this.pending = undefined; return 'activate';
    }
    this.pending = { key: g.key, action, x, y, time };
    return 'armed';
  }
  cancel() { this.gesture = undefined; this.pending = undefined; }
}
