import { sponsorIndex, type SponsorDay, type StudioState } from '@cricstudio/shared';

const KEEP_DAYS = 90;
const localDay = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Adds up how long and how often each sponsor line was really on screen while the show was live. */
export class SponsorLog {
  private showing: string | null = null;
  private last = 0;
  dirty = false;

  constructor(private days: SponsorDay[] = []) {
    if (!Array.isArray(days)) this.days = [];
  }

  tick(state: Pick<StudioState, 'banner' | 'brand' | 'featured'>, live: boolean, now = Date.now()) {
    const lines = (state.brand.sponsors ?? []).filter(Boolean);
    const b = state.banner;
    // a viewer comment takes the banner's place while it is up
    const on = live && b?.kind === 'sponsor' && !state.featured && lines.length > 0;
    // a sleeping laptop or a stalled process must not be billed as airtime
    const elapsed = this.last ? Math.min(now - this.last, 3000) : 0;
    this.last = now;
    if (this.showing) {
      this.row(now, this.showing).seconds += elapsed / 1000;
      this.dirty = true;
    }
    const name = on ? lines[sponsorIndex(b!.since, now, lines.length)] : null;
    if (name && name !== this.showing) {
      this.row(now, name).views++;
      this.dirty = true;
    }
    this.showing = name;
  }

  private row(now: number, name: string) {
    const day = localDay(now);
    let d = this.days.find((x) => x.day === day);
    if (!d) {
      this.days.push((d = { day, rows: [] }));
      this.days = this.days.slice(-KEEP_DAYS);
    }
    let r = d.rows.find((x) => x.name === name);
    if (!r) d.rows.push((r = { name, seconds: 0, views: 0 }));
    return r;
  }

  report(): SponsorDay[] {
    return this.days.map((d) => ({ day: d.day, rows: d.rows.map((r) => ({ ...r, seconds: Math.round(r.seconds) })) }));
  }

  /** saved form */
  toJSON() {
    return this.report();
  }
}
