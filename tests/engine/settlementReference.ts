export type ReferenceException =
  { kind: 'sc'; out: string; v: number } | { kind: 'inhibit' | 'sub'; t: string[]; v: number };

export interface ReferenceRule {
  id: string;
  prio: number;
  group?: string;
  out: string;
  cond: true | false | 'u';
  exc: ReferenceException[];
}

export interface ReferenceState {
  s: 'live' | 'out' | 'pending';
  why?: string;
  by?: ReferenceRule | undefined;
  tie?: boolean | undefined;
  was?: string | undefined;
}

const cmp = (a: ReferenceRule, b: ReferenceRule): number =>
  b.prio - a.prio || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const before = (a: ReferenceRule, b: ReferenceRule): boolean => cmp(a, b) < 0;
const sel = (k: ReferenceRule, kind: string, x: ReferenceRule): boolean =>
  k !== x &&
  !(kind === 'sub' && x.exc.length > 0) &&
  k.exc.some(
    (e) => (e.kind === 'inhibit' || e.kind === 'sub') && e.kind === kind && e.t.includes(x.id),
  );
const rivals = (a: ReferenceRule, b: ReferenceRule, rules: ReferenceRule[]): boolean =>
  a !== b &&
  a.prio === b.prio &&
  (a.exc.some((e) => e.kind === 'sc' && b.exc.some((f) => f.kind === 'sc' && f.out === e.out)) ||
    a.exc.some(
      (e) =>
        e.kind === 'sub' &&
        b.exc.some(
          (f) =>
            f.kind === 'sub' &&
            e.v !== f.v &&
            e.t.some(
              (t) =>
                f.t.includes(t) &&
                t !== a.id &&
                t !== b.id &&
                rules.some((rule) => rule.id === t && rule.exc.length === 0),
            ),
        ),
    ));
const scRivals = (a: ReferenceRule, b: ReferenceRule): boolean =>
  a.exc.some((e) => e.kind === 'sc' && b.exc.some((f) => f.kind === 'sc' && f.out === e.out));
const disputed = (a: ReferenceRule, b: ReferenceRule, rules: ReferenceRule[]): ReferenceRule[] =>
  rules.filter(
    (t) =>
      t !== a &&
      t !== b &&
      t.exc.length === 0 &&
      a.exc.some(
        (e) =>
          e.kind === 'sub' &&
          e.t.includes(t.id) &&
          b.exc.some((f) => f.kind === 'sub' && f.v !== e.v && f.t.includes(t.id)),
      ),
  );
const not = (v: number | undefined): number | undefined => (v === undefined ? undefined : 1 - v);
const or = (vs: (number | undefined)[]): number | undefined =>
  vs.some((v) => v === 1) ? 1 : vs.some((v) => v === undefined) ? undefined : 0;
const and = (vs: (number | undefined)[]): number | undefined => not(or(vs.map(not)));

function reads(
  x: ReferenceRule,
  rules: ReferenceRule[],
  carriers: ReferenceRule[],
): Set<ReferenceRule> {
  const on = new Set(
    carriers.filter((k) => before(k, x) && (sel(k, 'inhibit', x) || sel(x, 'inhibit', k))),
  );
  for (const k of carriers)
    if (rivals(k, x, rules) && before(k, x)) {
      on.add(k);
      if (!scRivals(k, x))
        for (const t of disputed(k, x, rules))
          for (const h of carriers) if (h.prio > x.prio && sel(h, 'inhibit', t)) on.add(h);
    }
  if (x.group)
    for (const m of rules)
      if (m !== x && m.group === x.group && m.prio >= x.prio) {
        for (const k of carriers)
          if (k !== m && sel(k, 'inhibit', m) && !(m.exc.length && before(m, k))) on.add(k);
        if (m.exc.length) on.add(m);
      }
  return on;
}

export function staticCycle(rules: ReferenceRule[]): boolean {
  const carriers = rules.filter((r) => r.exc.length);
  const on = new Map(carriers.map((c) => [c, reads(c, rules, carriers)]));
  const done = new Set<ReferenceRule>();
  for (let grew = true; grew;) {
    grew = false;
    for (const c of carriers)
      if (!done.has(c) && [...(on.get(c) ?? [])].every((k) => done.has(k) || (k !== c && false))) {
        done.add(c);
        grew = true;
      }
  }
  return done.size !== carriers.length;
}

export function settle(all: ReferenceRule[], failures = new Set<ReferenceRule>()) {
  const rules = all.filter((r) => r.cond !== false).sort(cmp);
  const carriers = rules.filter((r) => r.exc.length);
  const c = (r: ReferenceRule): number | undefined => (r.cond === 'u' ? undefined : 1);
  const contested = (o: ReferenceRule, x: ReferenceRule): number | undefined =>
    or(
      disputed(o, x, rules).map((t) =>
        and([
          c(t) === 1 && failures.has(t) ? undefined : c(t),
          not(
            or(
              carriers
                .filter((h) => h.prio > x.prio && sel(h, 'inhibit', t))
                .map((h) => (force.get(h) === undefined ? undefined : fire.get(h))),
            ),
          ),
        ]),
      ),
    );
  const fire = new Map<ReferenceRule, number | undefined>();
  const force = new Map<ReferenceRule, number | undefined>();
  const conf = new Map<ReferenceRule, number | undefined>();
  const eff = (k: ReferenceRule): number | undefined =>
    force.get(k) === undefined ? undefined : fire.get(k);
  const inhibitors = (r: ReferenceRule): ReferenceRule[] =>
    carriers.filter((k) => sel(k, 'inhibit', r) && !(r.exc.length && before(r, k)));
  const inhibited = (r: ReferenceRule): number | undefined => or(inhibitors(r).map(eff));
  const alive = (m: ReferenceRule): number | undefined => {
    if (m.exc.length && conf.get(m) === 1 && force.get(m) === undefined) return undefined;
    const v = and([c(m), not(inhibited(m)), not(conf.get(m) ?? (m.exc.length ? conf.get(m) : 0))]);
    return v === 1 && failures.has(m) ? undefined : v;
  };
  const beaten = (x: ReferenceRule): number | undefined =>
    !x.group
      ? 0
      : or(
          rules
            .filter((m) => m !== x && m.group === x.group && m.prio >= x.prio)
            .map((m) => {
              const a = alive(m);
              if (m.prio > x.prio) return a;
              if (a === 1 && !before(m, x)) return 0;
              return a === 1 && c(x) === undefined ? undefined : a;
            }),
        );
  const inhBefore = (x: ReferenceRule): number | undefined =>
    or(carriers.filter((k) => before(k, x) && sel(k, 'inhibit', x)).map(eff));
  for (let grew = true; grew;) {
    grew = false;
    for (const x of carriers) {
      const f = and([c(x), not(inhBefore(x)), not(beaten(x))]);
      if (f !== undefined && force.get(x) === undefined) {
        force.set(x, f);
        grew = true;
      }
      const k = or([
        ...carriers.filter((o) => before(o, x) && sel(x, 'inhibit', o)).map((o) => fire.get(o)),
        ...carriers
          .filter((o) => rivals(o, x, rules) && before(o, x))
          .map((o) => (scRivals(o, x) ? fire.get(o) : and([fire.get(o), contested(o, x)]))),
      ]);
      if (k !== undefined && conf.get(x) === undefined) {
        conf.set(x, k);
        grew = true;
      }
      const v = and([force.get(x), not(conf.get(x))]);
      if (v !== undefined && fire.get(x) === undefined) {
        fire.set(x, v);
        grew = true;
      }
    }
  }
  const st = new Map<ReferenceRule, ReferenceState>();
  const fired = carriers.filter((k) => fire.get(k) === 1);
  for (const r of rules) {
    const isFired = fire.get(r) === 1;
    const holders = carriers.filter(
      (k) =>
        fire.get(k) !== 1 && eff(k) === undefined && (sel(k, 'inhibit', r) || sel(k, 'sub', r)),
    );
    const b = beaten(r);
    const h = inhibited(r);
    if (h === 1 && !isFired) {
      st.set(r, { s: 'out', why: 'INHIBITED', by: inhibitors(r).find((k) => fire.get(k) === 1) });
    } else if (b === 1) {
      const w = rules.find((m) => m !== r && m.group === r.group && before(m, r) && alive(m) === 1);
      st.set(r, {
        s: 'out',
        why: w!.prio === r.prio ? 'RULE_CONFLICT' : 'DOMINATED',
        by: w,
        tie: w!.prio === r.prio,
      });
    } else if (r.exc.length && force.get(r) === 1 && conf.get(r) === 1) {
      st.set(r, { s: 'out', why: 'RULE_CONFLICT' });
    } else if (r.cond === 'u') st.set(r, { s: 'pending', why: 'UNDETERMINED' });
    else if (isFired && holders.length)
      st.set(r, { s: 'pending', why: 'UNDETERMINED', by: holders[0] });
    else if (holders.length) st.set(r, { s: 'pending', why: 'PENDING_CARRIER', by: holders[0] });
    else if (b === undefined) {
      st.set(r, {
        s: 'pending',
        why: 'PENDING_DOMINANT',
        by: rules.find(
          (m) => m !== r && m.group === r.group && m.prio >= r.prio && alive(m) === undefined,
        ),
      });
    } else if (r.exc.length && conf.get(r) === 1) st.set(r, { s: 'out', why: 'RULE_CONFLICT' });
    else if (r.exc.length && conf.get(r) === undefined)
      st.set(r, { s: 'pending', why: 'UNDETERMINED' });
    else st.set(r, { s: 'live' });
  }
  const base = new Map(st);
  const claims = new Map<string, { by: ReferenceRule; v: number }>();
  const undet = new Set<string>();
  for (const name of new Set(
    carriers.flatMap((k) => k.exc.flatMap((e) => (e.kind === 'sc' ? [e.out] : []))),
  )) {
    for (const k of carriers) {
      const e = k.exc.find((x) => x.kind === 'sc' && x.out === name);
      if (!e || e.kind !== 'sc') continue;
      const won = claims.get(name);
      if (won && k.prio < won.by.prio) break;
      if (fire.get(k) === 1 && !won) {
        claims.set(name, { by: k, v: e.v });
        continue;
      }
      if (st.get(k)!.s === 'pending') {
        undet.add(name);
        break;
      }
    }
  }
  for (const t of rules) {
    const s = st.get(t)!;
    const w = claims.get(t.out);
    if (
      w &&
      w.by !== t &&
      !undet.has(t.out) &&
      !(t.exc.length && fire.get(t) !== 1) &&
      (s.s !== 'out' || s.why !== 'RULE_CONFLICT' || (s.tie && !t.exc.length))
    ) {
      st.set(t, {
        s: 'out',
        why: 'SHORT_CIRCUITED',
        by: w.by,
        was: s.why,
        tie: s.tie,
      } as ReferenceState);
    } else if (undet.has(t.out) && s.s === 'live')
      st.set(t, { s: 'pending', why: fire.get(t) === 1 ? 'UNDETERMINED' : 'PENDING_CARRIER' });
  }
  const outs: Record<string, { status: 'settled' | 'undetermined'; v?: string }> = {};
  for (const name of new Set(all.map((r) => r.out).concat([...claims.keys()]))) {
    const pend = rules.filter((r) => r.out === name && st.get(r)!.s === 'pending');
    if (undet.has(name) || pend.length) outs[name] = { status: 'undetermined' };
    else {
      const w = claims.get(name);
      outs[name] = {
        status: 'settled',
        ...(w
          ? { v: `!${w.by.id}=${w.v}` }
          : {
              v: rules
                .filter((r) => r.out === name && st.get(r)!.s === 'live')
                .map((r) => r.id)
                .sort()
                .join('+'),
            }),
      };
    }
  }
  return { st, base, outs, fired, claims, force, fire };
}
