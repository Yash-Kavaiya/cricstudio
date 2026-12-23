import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import type { TeamMember } from '@cricstudio/shared';
import { api } from '../lib/api';
import { account, useAccount } from '../lib/account';
import { studioStore } from '../lib/storage';

/** Who may run this studio. Needs an account, because links alone can't tell people apart. */
export function TeamBox({ studioId, onLeft }: { studioId: string; onLeft: () => void }) {
  const a = useAccount();
  const [team, setTeam] = useState<{ role: TeamMember['role']; members: TeamMember[] } | null>(null);
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const kept = !!a?.studios.includes(studioId);
  const session = a?.session;
  const load = useCallback(() => {
    if (session && kept) api.team(session, studioId).then(setTeam, (e) => setError(e.message));
  }, [session, kept, studioId]);
  useEffect(load, [load]);
  const run = (p: Promise<unknown>) => (setError(null), p.catch((e) => setError((e as Error).message)));

  const title = <Typography variant="subtitle2">Team</Typography>;
  if (!a) return <Box>{title}<Typography variant="body2" color="text.secondary">Sign in on the dashboard to share this studio with your team and open it on other devices.</Typography></Box>;
  if (!kept)
    return (
      <Stack spacing={1} alignItems="flex-start">
        {title}
        <Typography variant="body2" color="text.secondary">This studio is only in this browser.</Typography>
        <Button variant="outlined" onClick={() => void run(account.keep(studioStore.get(studioId)!))}>Save to my account</Button>
        {error && <Alert severity="error">{error}</Alert>}
      </Stack>
    );
  return (
    <Stack spacing={1}>
      {title}
      <Typography variant="body2" color="text.secondary">Team members get full host controls. One person hosts at a time: when someone else opens the studio, they take over.</Typography>
      {team?.members.map((m) => (
        <Stack key={m.userId} direction="row" alignItems="center" spacing={1}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="body2" noWrap>{m.name}{m.userId === a.user.id ? ' (you)' : ''} · {m.role === 'owner' ? 'Owner' : 'Producer'}</Typography>
            <Typography variant="caption" color="text.secondary" noWrap component="div">{m.email}</Typography>
          </Box>
          {team.role === 'owner' && m.userId !== a.user.id && <Button size="small" color="error" onClick={() => setAsking(m.userId)}>Remove</Button>}
        </Stack>
      ))}
      {asking && (
        <Alert
          severity="warning"
          action={
            <Stack direction="row">
              <Button size="small" color="inherit" onClick={() => setAsking(null)}>Cancel</Button>
              <Button
                size="small"
                color="inherit"
                onClick={() =>
                  void run(
                    api.teamRemove(a.session, studioId, asking).then(({ studio: { role: _r, ...s } }) => {
                      studioStore.save(s);
                      location.reload(); // reconnect with the new keys
                    }),
                  )
                }
              >
                Remove
              </Button>
            </Stack>
          }
        >
          Removing someone replaces every link of this studio. Send guests, OBS and scorers their new links.
        </Alert>
      )}
      {team?.role === 'owner' && (link ? <TextField fullWidth value={link} InputProps={{ readOnly: true }} onFocus={(e) => e.target.select()} helperText="Send this to one person. It works for 7 days." /> : null)}
      <Stack direction="row" spacing={1}>
        {team?.role === 'owner' && !link && (
          <Button variant="outlined" onClick={() => void run(api.teamInvite(a.session, studioId).then((r) => setLink(`${location.origin}/team/${studioId}.${r.token}`)))}>
            Create team invite
          </Button>
        )}
        {team?.role === 'producer' && <Button color="error" onClick={() => void run(api.leaveStudio(a.session, studioId).then(() => (account.forget(studioId), onLeft())))}>Leave this team</Button>}
      </Stack>
      {error && <Alert severity="error">{error}</Alert>}
    </Stack>
  );
}
