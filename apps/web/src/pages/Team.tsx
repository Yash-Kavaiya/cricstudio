import { useEffect, useState } from 'react';
import { Alert, Button, Stack, Typography } from '@mui/material';
import { useNavigate, useParams } from 'react-router-dom';
import { AccountDialog } from '../components/AccountDialog';
import { Logo } from '../components/Logo';
import { account, useAccount } from '../lib/account';
import { api } from '../lib/api';

/** Team invitation: /team/<studioId>.<expires>.<signature> */
export function Team() {
  const { token = '' } = useParams();
  const dot = token.indexOf('.');
  const id = token.slice(0, Math.max(0, dot));
  const nav = useNavigate();
  const a = useAccount();
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (id) api.studio(id).then((s) => setName(s.name), () => setError('This studio no longer exists.'));
    else setError('This invitation link is incomplete.');
  }, [id]);
  const join = async () => {
    try {
      await api.teamJoin(a!.session, id, token.slice(dot + 1));
      await account.sync();
      nav(`/studio/${id}`);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Stack alignItems="center" justifyContent="center" sx={{ minHeight: '100vh', p: 3, textAlign: 'center' }} spacing={2}>
      <Logo />
      {error ? <Alert severity="error">{error}</Alert> : <Typography variant="h5">Join the team for {name || 'this studio'}</Typography>}
      {!error && <Typography color="text.secondary">You will be able to host the show and change its settings.</Typography>}
      {!error && (a ? <Button variant="contained" size="large" onClick={() => void join()}>Join as {a.user.name}</Button> : <Button variant="contained" size="large" onClick={() => setOpen(true)}>Sign in to join</Button>)}
      {open && <AccountDialog onClose={() => setOpen(false)} />}
    </Stack>
  );
}
