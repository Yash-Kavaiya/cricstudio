import { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import { api } from '../lib/api';
import { account } from '../lib/account';

type Mode = 'login' | 'register' | 'reset';
const TITLE: Record<Mode, string> = { login: 'Sign in', register: 'Create an account', reset: 'Reset your password' };

export function AccountDialog({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState<Mode>('login');
  const [f, setF] = useState({ email: '', password: '', name: '', code: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<string | null>(null);
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }) });
  const go = (m: Mode) => (setMode(m), setError(null));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = mode === 'login' ? await api.login(f.email, f.password) : mode === 'register' ? await api.register(f.email, f.password, f.name) : await api.resetPassword(f.email, f.code, f.password);
      const code = (r as { recoveryCode?: string }).recoveryCode;
      if (code) setRecovery(code);
      await account.signedIn(r);
      if (!code) onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (recovery)
    return (
      <Dialog open maxWidth="xs" fullWidth>
        <DialogTitle>Save your recovery code</DialogTitle>
        <DialogContent>
          <Typography>If you forget your password, this code is the only way back into your account. It is shown once.</Typography>
          <Box sx={{ my: 2, p: 2, borderRadius: 1.5, bgcolor: 'action.hover', fontFamily: 'monospace', fontSize: 20, textAlign: 'center', userSelect: 'all' }}>{recovery}</Box>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => void navigator.clipboard.writeText(recovery)}>Copy</Button>
          <Button variant="contained" onClick={onClose}>I saved it</Button>
        </DialogActions>
      </Dialog>
    );

  return (
    <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
      <form onSubmit={(e) => (e.preventDefault(), void submit())}>
        <DialogTitle>{TITLE[mode]}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Typography variant="body2" color="text.secondary">Your studios open on any device when you are signed in, and you can share them with a team.</Typography>
            {mode === 'register' && <TextField label="Your name" autoComplete="name" {...field('name')} />}
            <TextField label="Email" type="email" required autoComplete="email" {...field('email')} />
            {mode === 'reset' && <TextField label="Recovery code" required autoComplete="off" {...field('code')} />}
            <TextField label={mode === 'login' ? 'Password' : 'New password (8 characters or more)'} type="password" required autoComplete={mode === 'login' ? 'current-password' : 'new-password'} {...field('password')} />
            {error && <Alert severity="error">{error}</Alert>}
            <Stack direction="row" spacing={1}>
              {mode !== 'login' && <Button size="small" onClick={() => go('login')}>I have an account</Button>}
              {mode !== 'register' && <Button size="small" onClick={() => go('register')}>Create an account</Button>}
              {mode === 'login' && <Button size="small" onClick={() => go('reset')}>Forgot password</Button>}
            </Stack>
          </Stack>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="contained" disabled={busy}>{mode === 'login' ? 'Sign in' : mode === 'register' ? 'Create account' : 'Set new password'}</Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
