import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Menu, MenuItem, Stack, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { useParams } from 'react-router-dom';
import { io, type Socket } from 'socket.io-client';
import type { ExtraKind, ScoreAction, ScorerView, WicketKind } from '@cricstudio/shared';
import { Icon } from '../components/Icon';
import { API_BASE } from '../lib/api';

interface Reply {
  ok: boolean;
  error?: string;
  fatal?: boolean;
  view?: ScorerView;
}

/** The scoring connection. One request at a time: every button waits for the server's answer. */
function useScorer(token: string) {
  const [view, setView] = useState<ScorerView | null>(null);
  const [online, setOnline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const socket = useRef<Socket | null>(null);

  useEffect(() => {
    const dot = token.indexOf('.');
    const studioId = token.slice(0, dot);
    if (dot < 1) return setFatal('This scoring link is incomplete.');
    const opts = { transports: ['websocket'], query: { studio: studioId } };
    const s = API_BASE ? io(API_BASE, opts) : io(opts);
    socket.current = s;
    s.on('connect', () =>
      s.emit('score:join', { studioId, token: token.slice(dot + 1) }, (r: Reply) => {
        if (r.ok && r.view) {
          setView(r.view);
          setOnline(true);
          setError(null);
        } else if (r.fatal) {
          setFatal(r.error ?? 'Could not open the scoring link');
          s.disconnect();
        } else {
          setError(r.error ?? 'Could not connect');
          setTimeout(() => s.disconnect().connect(), 3000);
        }
      }),
    );
    s.on('disconnect', (why) => {
      setOnline(false);
      if (why === 'io server disconnect') s.connect();
    });
    s.on('score:view', setView);
    return () => void s.disconnect();
  }, [token]);

  const send = async (event: string, payload: object): Promise<boolean> => {
    if (!socket.current || busy) return false;
    setBusy(true);
    try {
      const r: Reply = await socket.current.timeout(8000).emitWithAck(event, payload);
      if (r.view) setView(r.view);
      setError(r.ok ? null : (r.error ?? 'That did not work'));
      return r.ok;
    } catch {
      setError('No answer from the server. Check the score before you tap again.');
      socket.current.disconnect().connect(); // joining again brings the real score
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { view, online, busy, error, fatal, send, clearError: () => setError(null) };
}

type Scorer = ReturnType<typeof useScorer>;

const Big = ({ children, onClick, disabled, color, label }: { children: ReactNode; onClick: () => void; disabled?: boolean; color?: 'error' | 'success' | 'primary' | 'inherit'; label?: string }) => (
  <Button variant={color && color !== 'inherit' ? 'contained' : 'outlined'} color={color ?? 'inherit'} disabled={disabled} onClick={onClick} aria-label={label} sx={{ minWidth: 0, minHeight: 64, px: 0.5, fontSize: 22, fontWeight: 700, borderColor: 'divider' }}>
    {children}
  </Button>
);

function Setup({ s, onDone, replace }: { s: Scorer; onDone: () => void; replace: boolean }) {
  const old = s.view?.setup;
  const [title, setTitle] = useState(old?.title ?? '');
  const [venue, setVenue] = useState(old?.venue ?? '');
  const [overs, setOvers] = useState(String(old?.overs ?? 10));
  const [side, setSide] = useState(String(old?.side ?? 11));
  const [names, setNames] = useState(['', '']);
  const [players, setPlayers] = useState(['', '']);
  const [toss, setToss] = useState<0 | 1 | null>(null);
  const [first, setFirst] = useState<0 | 1>(0);
  const at = (list: string[], i: number, v: string) => list.map((x, k) => (k === i ? v : x));
  const label = (i: number) => names[i].trim() || `Team ${i + 1}`;
  const start = async () => {
    const setup = { title, venue, overs: Number(overs), side: Number(side), teams: names.map((name, i) => ({ name, players: players[i].split(/[\n,]/) })), battingFirst: first, tossWinner: toss };
    if (await s.send('score:setup', { setup, replace })) onDone();
  };
  return (
    <Stack spacing={2} component="form" onSubmit={(e) => (e.preventDefault(), void start())}>
      <Typography variant="h5">New match</Typography>
      {[0, 1].map((i) => (
        <Stack key={i} spacing={1}>
          <TextField label={`Team ${i + 1}`} required value={names[i]} onChange={(e) => setNames(at(names, i, e.target.value.slice(0, 40)))} />
          <TextField label={`${label(i)} players (optional)`} placeholder="One name per line" multiline minRows={2} maxRows={11} value={players[i]} onChange={(e) => setPlayers(at(players, i, e.target.value))} />
        </Stack>
      ))}
      <Stack direction="row" spacing={1}>
        <TextField fullWidth label="Overs a side" type="number" value={overs} onChange={(e) => setOvers(e.target.value)} inputProps={{ min: 1, max: 50, inputMode: 'numeric' }} />
        <TextField fullWidth label="Players a side" type="number" value={side} onChange={(e) => setSide(e.target.value)} inputProps={{ min: 2, max: 11, inputMode: 'numeric' }} />
      </Stack>
      <Box>
        <Typography variant="body2" id="first-label" sx={{ mb: 0.5 }}>Batting first</Typography>
        <ToggleButtonGroup exclusive fullWidth aria-labelledby="first-label" value={first} onChange={(_, v) => v !== null && setFirst(v)}>
          {[0, 1].map((i) => <ToggleButton key={i} value={i}>{label(i)}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>
      <Box>
        <Typography variant="body2" id="toss-label" sx={{ mb: 0.5 }}>Won the toss (optional)</Typography>
        <ToggleButtonGroup exclusive fullWidth aria-labelledby="toss-label" value={toss} onChange={(_, v) => setToss(v)}>
          {[0, 1].map((i) => <ToggleButton key={i} value={i}>{label(i)}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>
      <TextField label="Competition (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
      <TextField label="Ground (optional)" value={venue} onChange={(e) => setVenue(e.target.value)} />
      {s.error && <Alert severity="error">{s.error}</Alert>}
      <Typography variant="body2" color="text.secondary">Players without a name get a number. You can rename anyone during the match.</Typography>
      <Stack direction="row" spacing={1}>
        {replace && <Button size="large" onClick={onDone}>Cancel</Button>}
        <Button type="submit" size="large" variant="contained" fullWidth disabled={!s.online || s.busy || !names[0].trim() || !names[1].trim()} sx={{ minHeight: 52 }}>
          Start scoring
        </Button>
      </Stack>
    </Stack>
  );
}

function PickList({ ids, name, onPick, disabled, picked = [] }: { ids: string[]; name: (id: string) => string; onPick: (id: string) => void; disabled: boolean; picked?: string[] }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
      {ids.map((id) => (
        <Button key={id} variant={picked.includes(id) ? 'contained' : 'outlined'} disabled={disabled} onClick={() => onPick(id)} sx={{ minHeight: 52, px: 1, borderColor: 'divider' }}>
          {name(id)}
        </Button>
      ))}
    </Box>
  );
}

const KINDS: { id: WicketKind; label: string }[] = [
  { id: 'bowled', label: 'Bowled' },
  { id: 'caught', label: 'Caught' },
  { id: 'lbw', label: 'LBW' },
  { id: 'run out', label: 'Run out' },
  { id: 'stumped', label: 'Stumped' },
  { id: 'hit wicket', label: 'Hit wicket' },
];
const kindsFor = (extra: ExtraKind | null) =>
  KINDS.filter((k) => (!extra ? true : extra === 'wide' ? ['run out', 'stumped', 'hit wicket'].includes(k.id) : k.id === 'run out'));

function WicketDialog({ v, extra, name, onClose, onAct }: { v: ScorerView; extra: ExtraKind | null; name: (id: string | null) => string; onClose: () => void; onAct: (a: ScoreAction) => void }) {
  const kinds = kindsFor(extra);
  const [kind, setKind] = useState<WicketKind>(kinds.length === 1 ? kinds[0].id : 'bowled');
  const chosen = kinds.some((k) => k.id === kind) ? kind : kinds[0].id;
  const [out, setOut] = useState<'striker' | 'nonStriker'>('striker');
  const [runs, setRuns] = useState(0);
  const [fielder, setFielder] = useState('');
  const runOut = chosen === 'run out';
  const field = v.setup!.teams[v.battingTeam ? 0 : 1].players;
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>How was the wicket taken?</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
            {kinds.map((k) => (
              <Button key={k.id} variant={chosen === k.id ? 'contained' : 'outlined'} aria-pressed={chosen === k.id} onClick={() => setKind(k.id)} sx={{ minHeight: 48 }}>
                {k.label}
              </Button>
            ))}
          </Box>
          {runOut && (
            <>
              <ToggleButtonGroup exclusive fullWidth aria-label="Who is out" value={out} onChange={(_, x) => x && setOut(x)}>
                <ToggleButton value="striker">{name(v.striker)}</ToggleButton>
                <ToggleButton value="nonStriker">{name(v.nonStriker)}</ToggleButton>
              </ToggleButtonGroup>
              <Box>
                <Typography variant="body2" sx={{ mb: 0.5 }}>Runs completed before the run out</Typography>
                <ToggleButtonGroup exclusive fullWidth value={runs} onChange={(_, x) => x !== null && setRuns(x)}>
                  {[0, 1, 2, 3].map((n) => <ToggleButton key={n} value={n} aria-label={`${n} runs`}>{n}</ToggleButton>)}
                </ToggleButtonGroup>
              </Box>
            </>
          )}
          {['caught', 'stumped', 'run out'].includes(chosen) && (
            <TextField select SelectProps={{ native: true }} label={chosen === 'caught' ? 'Caught by' : chosen === 'stumped' ? 'Keeper' : 'Fielder'} value={fielder} onChange={(e) => setFielder(e.target.value)} InputLabelProps={{ shrink: true }}>
              <option value="">Not recorded</option>
              {field.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}
            </TextField>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ p: 2 }}>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          color="error"
          onClick={() => onAct({ t: 'ball', runs: runOut ? runs : 0, ...(extra ? { extra } : {}), wicket: { kind: chosen, ...(runOut ? { out } : {}), ...(fielder ? { fielder } : {}) } })}
        >
          Record wicket
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Pad({ s, v, onNew }: { s: Scorer; v: ScorerView; onNew: () => void }) {
  const [extra, setExtra] = useState<ExtraKind | null>(null);
  const [wicket, setWicket] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; text: string; go: () => void } | null>(null);
  const [rename, setRename] = useState(false);
  const [open, setOpen] = useState<string[]>([]);
  const names = useMemo(() => new Map(v.setup!.teams.flatMap((t) => t.players.map((p) => [p.id, p.name] as const))), [v.setup]);
  const name = (id: string | null) => (id && names.get(id)) || '–';
  const d = v.detail!;
  const inn = d.innings.at(-1);
  const off = !s.online || s.busy;
  const act = async (action: ScoreAction) => {
    setWicket(false);
    if (await s.send('score:act', { n: v.n, action })) setExtra(null);
  };
  useEffect(() => setOpen([]), [v.needs, inn?.number]);

  const bat = (id: string | null) => inn?.batting.find((b) => b.id === id);
  const bw = inn?.bowling.find((b) => b.id === v.bowler);
  const over = d.state === 'post';
  const live = !over && v.needs !== 'start';
  const batting = v.setup!.teams[v.battingTeam];
  const bowling = v.setup!.teams[v.battingTeam ? 0 : 1];
  const runLabel = (n: number) => (extra === 'wide' ? (n ? `Wd+${n}` : 'Wd') : extra === 'noball' ? (n ? `Nb+${n}` : 'Nb') : extra ? `${n}${extra === 'bye' ? 'b' : 'lb'}` : String(n));

  return (
    <Stack spacing={1.5}>
      <Box sx={{ p: 2, borderRadius: 2, bgcolor: 'background.paper', border: 1, borderColor: 'divider' }}>
        <Stack direction="row" alignItems="baseline" spacing={1.5}>
          <Typography variant="h6">{inn?.teamAbbr ?? batting.abbr}</Typography>
          <Typography sx={{ fontSize: 40, fontWeight: 800, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{inn ? `${inn.runs}/${inn.wickets}` : '0/0'}</Typography>
          <Typography color="text.secondary">{inn?.overs ?? 0} / {v.setup!.overs} ov</Typography>
        </Stack>
        <Typography variant="body2" sx={{ mt: 0.5 }}>{d.summary}</Typography>
        {live && (
          <Stack spacing={0.25} sx={{ mt: 1.5 }}>
            {([['striker', v.striker], ['nonStriker', v.nonStriker]] as const).map(([k, id]) =>
              id ? (
                <Stack key={k} direction="row">
                  <Typography sx={{ flex: 1, fontWeight: k === 'striker' ? 700 : 400 }} noWrap>{name(id)}{k === 'striker' ? ' (on strike)' : ''}</Typography>
                  <Typography sx={{ fontVariantNumeric: 'tabular-nums' }}>{bat(id)?.runs} ({bat(id)?.balls})</Typography>
                </Stack>
              ) : null,
            )}
            {bw && (
              <Stack direction="row" sx={{ color: 'text.secondary' }}>
                <Typography sx={{ flex: 1 }} noWrap>{bw.name} bowling</Typography>
                <Typography sx={{ fontVariantNumeric: 'tabular-nums' }}>{bw.wickets}-{bw.conceded} ({bw.overs})</Typography>
              </Stack>
            )}
          </Stack>
        )}
        <Stack direction="row" gap={0.5} flexWrap="wrap" sx={{ mt: 1, minHeight: 26 }} aria-label="This over">
          {v.thisOver.map((b, i) => <Chip key={i} size="small" label={b} color={b.startsWith('W') && !b.startsWith('Wd') ? 'error' : b === '4' || b === '6' ? 'primary' : 'default'} />)}
        </Stack>
        <Typography variant="body2" color="text.secondary" role="status" sx={{ mt: 0.5 }}>{v.last}</Typography>
      </Box>

      {s.error && <Alert severity="error" onClose={s.clearError}>{s.error}</Alert>}

      {over ? (
        <Alert severity="success">{d.summary}. If the last ball was a mistake, press Undo.</Alert>
      ) : v.needs === 'start' ? (
        <Stack spacing={1}>
          {inn && <Alert severity="info">Innings break. {batting.name} bat next and need {(inn.runs ?? 0) + 1} to win.</Alert>}
          <Typography variant="subtitle1">{open.length < 2 ? `Pick ${open.length ? 'the other opener' : `who faces first for ${batting.name}`}` : `Pick the opening bowler for ${bowling.name}`}</Typography>
          <PickList
            ids={open.length < 2 ? v.canBat : v.canBowl}
            picked={open}
            disabled={off}
            name={name}
            onPick={(id) => {
              if (open.includes(id)) return setOpen(open.filter((x) => x !== id));
              if (open.length < 2) return setOpen([...open, id]);
              void act({ t: 'start', striker: open[0], nonStriker: open[1], bowler: id });
            }}
          />
          {open.length > 0 && <Button onClick={() => setOpen([])}>Start over</Button>}
        </Stack>
      ) : v.needs === 'batter' ? (
        <Stack spacing={1}>
          <Typography variant="subtitle1">Who comes in to bat?</Typography>
          <PickList ids={v.canBat} name={name} disabled={off} onPick={(id) => void act({ t: 'batter', id })} />
        </Stack>
      ) : v.needs === 'bowler' ? (
        <Stack spacing={1}>
          <Typography variant="subtitle1">Who bowls the next over?</Typography>
          <PickList ids={v.canBowl} name={name} disabled={off} onPick={(id) => void act({ t: 'bowler', id })} />
        </Stack>
      ) : (
        <>
          <ToggleButtonGroup exclusive fullWidth value={extra} onChange={(_, x) => setExtra(x)} aria-label="Extra" disabled={off}>
            {([['wide', 'Wide'], ['noball', 'No ball'], ['bye', 'Bye'], ['legbye', 'Leg bye']] as const).map(([k, l]) => <ToggleButton key={k} value={k} sx={{ minHeight: 52, px: 0.5 }}>{l}</ToggleButton>)}
          </ToggleButtonGroup>
          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 1 }}>
            {[0, 1, 2, 3, 4, 5, 6].map((n) => (
              <Big key={n} disabled={off || (!n && (extra === 'bye' || extra === 'legbye'))} color={!extra && (n === 4 || n === 6) ? 'primary' : undefined} onClick={() => void act({ t: 'ball', runs: n, ...(extra ? { extra } : {}) })}>
                {runLabel(n)}
              </Big>
            ))}
            <Big disabled={off} color="error" onClick={() => setWicket(true)}>Out</Big>
          </Box>
          {extra && <Typography variant="body2" color="text.secondary">{extra === 'wide' ? 'Now tap the runs they ran as well. Tap Wd for a plain wide.' : extra === 'noball' ? 'Now tap the runs off the bat. Tap Nb for none.' : 'Now tap how many they ran.'}</Typography>}
        </>
      )}

      <Stack direction="row" spacing={1}>
        <Button fullWidth variant="outlined" startIcon={<Icon name="undo" />} disabled={off || !v.n} onClick={() => void s.send('score:undo', { n: v.n })} sx={{ minHeight: 52 }}>Undo</Button>
        {live && <Button fullWidth variant="outlined" startIcon={<Icon name="swap_horiz" />} disabled={off || !!v.needs} onClick={() => void act({ t: 'swap' })} sx={{ minHeight: 52 }}>Swap</Button>}
        <Button fullWidth variant="outlined" startIcon={<Icon name="more_horiz" />} onClick={(e) => setMenu(e.currentTarget)} sx={{ minHeight: 52 }}>More</Button>
      </Stack>
      <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)} onClick={() => setMenu(null)}>
        <MenuItem onClick={() => setRename(true)}>Rename players</MenuItem>
        {live && v.striker && <MenuItem disabled={off} onClick={() => void act({ t: 'retire', who: 'striker' })}>{name(v.striker)} retires hurt</MenuItem>}
        {live && v.nonStriker && <MenuItem disabled={off} onClick={() => void act({ t: 'retire', who: 'nonStriker' })}>{name(v.nonStriker)} retires hurt</MenuItem>}
        {live && <MenuItem disabled={off} onClick={() => setConfirm({ title: 'End this innings?', text: 'Use this for a declaration, or when the innings stops early.', go: () => void act({ t: 'endInnings' }) })}>End innings</MenuItem>}
        {!over && <MenuItem disabled={off} onClick={() => setConfirm({ title: 'Abandon the match?', text: 'The match ends without a winner.', go: () => void act({ t: 'abandon' }) })}>Abandon match</MenuItem>}
        <MenuItem disabled={off} onClick={() => setConfirm({ title: 'Start a new match?', text: 'The score of this match will be deleted when the new one starts.', go: onNew })}>New match</MenuItem>
      </Menu>
      {wicket && <WicketDialog v={v} extra={extra} name={name} onClose={() => setWicket(false)} onAct={(a) => void act(a)} />}
      <Dialog open={!!confirm} onClose={() => setConfirm(null)}>
        <DialogTitle>{confirm?.title}</DialogTitle>
        <DialogContent>{confirm?.text}</DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirm(null)}>Cancel</Button>
          <Button variant="contained" onClick={() => (confirm?.go(), setConfirm(null))}>Yes</Button>
        </DialogActions>
      </Dialog>
      <Dialog open={rename} onClose={() => setRename(false)} fullWidth maxWidth="xs">
        <DialogTitle>Rename players</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 1 }}>
            {v.setup!.teams.map((t) => (
              <Stack key={t.abbr + t.name} spacing={1}>
                <Typography variant="subtitle2">{t.name}</Typography>
                {t.players.map((p) => (
                  <TextField
                    key={`${p.id}${p.name}`}
                    defaultValue={p.name}
                    inputProps={{ maxLength: 40, 'aria-label': `Name of ${p.name}` }}
                    onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                    onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== p.name && void s.send('score:rename', { id: p.id, name: e.target.value })}
                  />
                ))}
              </Stack>
            ))}
          </Stack>
        </DialogContent>
        <DialogActions><Button onClick={() => setRename(false)}>Done</Button></DialogActions>
      </Dialog>
    </Stack>
  );
}

/** Phone scoring pad: /score/<studioId>.<scorerToken> */
export function Score() {
  const { token = '' } = useParams();
  const s = useScorer(token);
  const [fresh, setFresh] = useState(false);
  const v = s.view;
  if (s.fatal) return <Box sx={{ p: 2, maxWidth: 520, mx: 'auto' }}><Alert severity="error">{s.fatal}</Alert></Box>;
  if (!v)
    return (
      <Stack alignItems="center" justifyContent="center" sx={{ height: '100vh' }} spacing={2}>
        <CircularProgress />
        <Typography>{s.error ?? 'Opening the scorebook…'}</Typography>
      </Stack>
    );
  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
      <Box sx={{ maxWidth: 520, mx: 'auto', p: 2 }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
          <Typography variant="subtitle1" noWrap sx={{ flex: 1 }}>{v.studioName}</Typography>
          {!s.online ? <Chip size="small" color="warning" label="Offline, reconnecting" /> : v.setup && <Chip size="small" color={v.onAir ? 'success' : 'default'} label={v.onAir ? 'In the studio' : 'Not used in the studio'} />}
        </Stack>
        {!v.setup || fresh ? <Setup s={s} replace={!!v.setup} onDone={() => setFresh(false)} /> : <Pad s={s} v={v} onNew={() => setFresh(true)} />}
      </Box>
    </Box>
  );
}
