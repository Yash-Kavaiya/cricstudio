import { useState } from 'react';
import { Alert, Box, Button, Chip, Divider, FormControlLabel, IconButton, Link, Stack, Switch, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { apiUrl } from '../../lib/api';
import type { StudioClient } from '../../lib/studioClient';
import { Icon } from '../Icon';

export function ReplayPanel({ client }: { client: StudioClient }) {
  const st = client.state!;
  const replay = st.replay ?? { armed: false, source: null, playing: null };
  const [seconds, setSeconds] = useState(8);
  const [speed, setSpeed] = useState(0.5);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (p: Promise<unknown>) => (setError(null), p.catch((e) => setError((e as Error).message)));
  const live = st.live.state === 'live';
  const cloud = st.live.mode === 'livekit';
  const people = st.participants.filter((p) => p.role !== 'program');

  return (
    <Stack spacing={2}>
      {error && <Alert severity="error" onClose={() => setError(null)}>{error}</Alert>}
      <Box>
        <Stack direction="row" alignItems="center">
          <Typography variant="subtitle2" sx={{ flex: 1 }}>Instant replay</Typography>
          {replay.playing && <Chip size="small" color="error" label="ON AIR" />}
        </Stack>
        <FormControlLabel
          control={<Switch size="small" checked={replay.armed} onChange={(e) => void run(client.call('replay:arm', { armed: e.target.checked, source: replay.source }))} />}
          label={<Typography variant="body2">Keep the last seconds of a camera ready</Typography>}
        />
        {!replay.armed ? (
          <Typography variant="caption" color="text.secondary" component="div">Replays come from a camera or shared screen in this studio, such as a phone filming the pitch.</Typography>
        ) : (
          <Stack spacing={1.5} sx={{ mt: 1 }}>
            <TextField select SelectProps={{ native: true }} label="Camera to replay" InputLabelProps={{ shrink: true }} value={replay.source ?? ''} onChange={(e) => void run(client.call('replay:arm', { armed: true, source: e.target.value || null }))}>
              <option value="">Automatic (spotlight, then guests on stage)</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </TextField>
            <Stack direction="row" spacing={1}>
              <ToggleButtonGroup exclusive size="small" fullWidth aria-label="Length" value={seconds} onChange={(_, v) => v && setSeconds(v)}>
                {[5, 8, 12].map((n) => <ToggleButton key={n} value={n}>{n} s</ToggleButton>)}
              </ToggleButtonGroup>
              <ToggleButtonGroup exclusive size="small" fullWidth aria-label="Speed" value={speed} onChange={(_, v) => v && setSpeed(v)}>
                {[0.25, 0.5, 1].map((n) => <ToggleButton key={n} value={n}>{n}x</ToggleButton>)}
              </ToggleButtonGroup>
            </Stack>
            {replay.playing ? (
              <Button variant="contained" color="error" startIcon={<Icon name="stop" />} onClick={() => void run(client.call('replay:stop'))}>Stop replay</Button>
            ) : (
              <Button variant="contained" startIcon={<Icon name="replay" />} onClick={() => void run(client.call('replay:play', { seconds, speed }))}>Replay the last {seconds} seconds</Button>
            )}
          </Stack>
        )}
      </Box>
      <Divider />
      <Box>
        <Typography variant="subtitle2">Highlight clips</Typography>
        <FormControlLabel
          control={<Switch size="small" checked={st.autoClips !== false} onChange={(e) => void run(client.patch({ autoClips: e.target.checked }))} />}
          label={<Typography variant="body2">Save wickets, sixes and milestones by itself</Typography>}
        />
        <Button
          fullWidth
          variant="outlined"
          startIcon={<Icon name="content_cut" />}
          disabled={!live || cloud || busy}
          onClick={() => (setBusy(true), void run(client.call('clips:take', { seconds: 30 })).finally(() => setBusy(false)))}
          sx={{ my: 1 }}
        >
          Save the last 30 seconds
        </Button>
        <Typography variant="caption" color="text.secondary" component="div">
          {cloud ? 'Clips are not available when LiveKit runs the broadcast.' : 'Clips are made while you are live. The newest 30 are kept for 30 days unless your server is set differently. Anyone with a clip’s link can watch it.'}
        </Typography>
      </Box>
      {client.clips.map((c) => (
        <Box key={c.id} sx={{ border: 1, borderColor: 'divider', borderRadius: 1.5, overflow: 'hidden' }}>
          <Box component="video" src={apiUrl(c.url)} controls preload="metadata" sx={{ width: '100%', display: 'block', aspectRatio: '16/9', bgcolor: '#000' }} />
          <Stack direction="row" alignItems="center" sx={{ p: 1 }} spacing={1}>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{c.title}</Typography>
              <Typography variant="caption" color="text.secondary">
                {c.seconds} s · <Link href={apiUrl(`${c.url}?download=1`)}>Download</Link> · {c.vertical ? <Link href={apiUrl(`${c.vertical}?download=1`)}>Vertical</Link> : 'Vertical version not ready'}
              </Typography>
            </Box>
            <IconButton size="small" aria-label={`Delete ${c.title}`} onClick={() => void run(client.call('clips:delete', { id: c.id }))}><Icon name="delete" size={20} /></IconButton>
          </Stack>
        </Box>
      ))}
    </Stack>
  );
}
