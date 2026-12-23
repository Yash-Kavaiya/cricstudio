import { useState } from 'react';
import { Alert, Box, Button, Chip, Divider, Stack, TextField, Typography } from '@mui/material';
import type { AudienceStatus } from '@cricstudio/shared';
import type { StudioClient } from '../../lib/studioClient';

const STATE = { off: 'Off', connecting: 'Connecting', live: 'Connected', error: 'Not connected' } as const;
const StateChip = ({ s }: { s: { state: AudienceStatus['twitch']['state'] } }) => <Chip size="small" color={s.state === 'live' ? 'success' : s.state === 'error' ? 'error' : 'default'} label={STATE[s.state]} />;

export function AudiencePanel({ client }: { client: StudioClient }) {
  const st = client.state!;
  const a = st.audience;
  const [setup, setSetup] = useState(a?.twitch.state === 'off' && a.youtube.state === 'off');
  const [twitch, setTwitch] = useState(a?.twitch.channel ?? '');
  const [youtube, setYoutube] = useState(a?.youtube.video ?? '');
  const [key, setKey] = useState('');
  const [answers, setAnswers] = useState(() => (st.poll?.options ?? client.match?.teams.map((t) => t.name) ?? []).join('\n'));
  const [error, setError] = useState<string | null>(null);
  const run = (p: Promise<unknown>) => (setError(null), p.then(() => true, (e) => (setError((e as Error).message), false)));
  if (!a) return null;
  const save = async () => {
    const ok = await run(client.call('audience:save', { twitch, youtube, ...(key.trim() ? { youtubeKey: key } : {}) }));
    if (ok) {
      setKey('');
      setSetup(false);
    }
  };
  const poll = st.poll;
  const total = poll?.votes.reduce((x, y) => x + y, 0) ?? 0;

  return (
    <Stack spacing={2}>
      {error && <Alert severity="error" onClose={() => setError(null)}>{error}</Alert>}
      <Box>
        <Stack direction="row" alignItems="center" spacing={1}>
          <Typography variant="subtitle2" sx={{ flex: 1 }}>Live chat</Typography>
          <Button size="small" onClick={() => setSetup(!setup)}>{setup ? 'Close' : 'Set up'}</Button>
        </Stack>
        {(['youtube', 'twitch'] as const).map((k) => (
          <Stack key={k} direction="row" spacing={1} alignItems="center" sx={{ py: 0.25 }}>
            <Typography variant="body2" sx={{ width: 64 }}>{k === 'youtube' ? 'YouTube' : 'Twitch'}</Typography>
            <StateChip s={a[k]} />
            <Typography variant="caption" color="text.secondary" sx={{ minWidth: 0 }}>{a[k].error}</Typography>
          </Stack>
        ))}
        {setup && (
          <Stack spacing={1.5} sx={{ mt: 1.5 }}>
            <TextField label="Twitch channel" placeholder="yourchannel" value={twitch} onChange={(e) => setTwitch(e.target.value)} />
            <TextField label="YouTube live video link" value={youtube} onChange={(e) => setYoutube(e.target.value)} />
            <TextField
              label={a.youtube.hasKey ? 'YouTube API key (saved, paste to replace)' : 'YouTube API key'}
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              helperText="Google Cloud Console: enable “YouTube Data API v3”, then create an API key. The free daily limit covers at least 5 hours of chat."
            />
            <Button variant="contained" onClick={() => void save()}>Save and connect</Button>
          </Stack>
        )}
      </Box>
      <Divider />
      <Box>
        <Stack direction="row" alignItems="center">
          <Typography variant="subtitle2" sx={{ flex: 1 }}>Fan poll</Typography>
          {poll && <Chip size="small" color={poll.open ? 'success' : 'default'} label={poll.open ? 'Voting open' : 'Voting closed'} />}
        </Stack>
        {poll ? (
          <Stack spacing={0.75} sx={{ mt: 1 }}>
            <Typography variant="body2">{st.brand.pollQuestion}</Typography>
            {poll.options.map((o, i) => (
              <Box key={o} sx={{ position: 'relative', borderRadius: 1, overflow: 'hidden', bgcolor: 'action.hover', px: 1.5, py: 0.75 }}>
                <Box sx={{ position: 'absolute', inset: 0, width: `${total ? (poll.votes[i] / total) * 100 : 0}%`, bgcolor: 'primary.main', opacity: 0.25 }} />
                <Stack direction="row" sx={{ position: 'relative' }}>
                  <Typography variant="body2" sx={{ flex: 1 }} noWrap>{i + 1}. {o}</Typography>
                  <Typography variant="body2">{poll.votes[i]}</Typography>
                </Stack>
              </Box>
            ))}
            <Stack direction="row" spacing={1}>
              {st.scene !== 'fanPoll' && <Button size="small" variant="contained" onClick={() => void run(client.setScene('fanPoll'))}>Show on screen</Button>}
              {poll.open && <Button size="small" onClick={() => void run(client.call('poll:set', { do: 'close' }))}>Close voting</Button>}
              <Button size="small" onClick={() => void run(client.call('poll:set', { do: 'clear' }))}>New poll</Button>
            </Stack>
          </Stack>
        ) : (
          <Stack spacing={1} sx={{ mt: 1 }}>
            <TextField label="Question" value={st.brand.pollQuestion} onChange={(e) => void run(client.patch({ brand: { ...st.brand, pollQuestion: e.target.value } }))} />
            <TextField label="Answers, one per line (2 to 4)" multiline minRows={2} value={answers} onChange={(e) => setAnswers(e.target.value)} helperText="Viewers vote by typing the number or the answer in the live chat. One vote each." />
            <Button variant="contained" onClick={() => void run(client.call('poll:set', { do: 'start', options: answers.split('\n') }))}>Start voting</Button>
          </Stack>
        )}
      </Box>
      <Divider />
      <Stack direction="row" alignItems="center">
        <Typography variant="subtitle2" sx={{ flex: 1 }}>Comments</Typography>
        {st.featured && <Button size="small" color="error" onClick={() => void run(client.call('audience:feature', { id: null }))}>Take off screen</Button>}
      </Stack>
      {!client.audienceChat.length && <Typography variant="body2" color="text.secondary">New comments appear here. Pick one to show it on the stream for 12 seconds.</Typography>}
      <Stack spacing={1}>
        {[...client.audienceChat].reverse().map((m) => (
          <Stack key={m.id} direction="row" spacing={1} alignItems="center">
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="caption" sx={{ fontWeight: 700, color: m.platform === 'youtube' ? 'error.main' : 'secondary.main' }}>{m.author}</Typography>
              <Typography variant="body2" sx={{ wordBreak: 'break-word' }}>{m.text}</Typography>
            </Box>
            <Button size="small" disabled={st.featured?.id === m.id} onClick={() => void run(client.call('audience:feature', { id: m.id }))}>{st.featured?.id === m.id ? 'On screen' : 'Show'}</Button>
          </Stack>
        ))}
      </Stack>
    </Stack>
  );
}
