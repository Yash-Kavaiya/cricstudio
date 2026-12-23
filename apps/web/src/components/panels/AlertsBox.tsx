import { useEffect, useState } from 'react';
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import type { AlertSettings } from '@cricstudio/shared';
import type { StudioClient } from '../../lib/studioClient';

const EMPTY = { telegramToken: '', telegramChatId: '', whatsappToken: '', whatsappPhoneId: '', whatsappTo: '' };

/** Messages to the host's phone when a platform drops. */
export function AlertsBox({ client }: { client: StudioClient }) {
  const [cur, setCur] = useState<AlertSettings | null>(null);
  const [f, setF] = useState(EMPTY);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (s: AlertSettings) => {
    setCur(s);
    setF({ ...EMPTY, telegramChatId: s.telegramChatId, whatsappPhoneId: s.whatsappPhoneId, whatsappTo: s.whatsappTo });
  };
  useEffect(() => {
    if (client.connected) client.call('alerts:get').then((r) => load(r.settings), () => undefined);
  }, [client, client.connected]);
  if (!cur) return null;
  const telegram = cur.hasTelegramToken && !!cur.telegramChatId;
  const whatsapp = cur.hasWhatsappToken && !!cur.whatsappPhoneId && !!cur.whatsappTo;
  const on = [telegram && 'Telegram', whatsapp && 'WhatsApp'].filter(Boolean).join(' and ');
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      const { telegramToken, whatsappToken, ...rest } = f;
      load((await client.call('alerts:save', { ...rest, ...(telegramToken ? { telegramToken } : {}), ...(whatsappToken ? { whatsappToken } : {}) })).settings);
      return 'Saved. Send a test to check it.';
    });
  const test = () =>
    run(async () => {
      const { results } = await client.call('alerts:test');
      const bad = results.filter((r: { ok: boolean }) => !r.ok);
      if (bad.length) throw new Error(bad.map((r: { channel: string; error: string }) => `${r.channel}: ${r.error}`).join('. '));
      return 'Test sent. Check your phone.';
    });
  const field = (k: keyof typeof f, label: string, secret = false) => (
    <TextField label={label} type={secret ? 'password' : 'text'} autoComplete="off" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
  );
  return (
    <Box sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1.5 }}>
      <Stack direction="row" alignItems="center">
        <Box sx={{ flex: 1 }}>
          <Typography variant="subtitle2">Phone alerts</Typography>
          <Typography variant="caption" color="text.secondary">{on ? `On: ${on}` : 'Get a message when a platform disconnects'}</Typography>
        </Box>
        {on && <Button size="small" disabled={busy} onClick={() => void test()}>Test</Button>}
        <Button size="small" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Set up'}</Button>
      </Stack>
      {open && (
        <Stack spacing={1.5} sx={{ mt: 1.5 }}>
          <Typography variant="body2">Telegram: create a bot with @BotFather, send your bot any message, then enter its token and your chat ID.</Typography>
          {field('telegramToken', cur.hasTelegramToken ? 'Bot token (saved, paste to replace)' : 'Bot token', true)}
          {field('telegramChatId', 'Chat ID')}
          <Typography variant="body2">WhatsApp: needs a WhatsApp Business number from Meta. It only delivers alerts within 24 hours of your last message to that number, so message it before each show.</Typography>
          {field('whatsappToken', cur.hasWhatsappToken ? 'Access token (saved, paste to replace)' : 'Access token', true)}
          {field('whatsappPhoneId', 'Phone number ID')}
          {field('whatsappTo', 'Your WhatsApp number with country code')}
          <Stack direction="row" spacing={1}>
            <Button variant="contained" disabled={busy} onClick={() => void save()}>Save</Button>
            {on && <Button color="error" disabled={busy} onClick={() => void run(async () => (load((await client.call('alerts:save', { telegramToken: null, whatsappToken: null })).settings), 'Alerts are off.'))}>Turn off</Button>}
          </Stack>
        </Stack>
      )}
      {msg && <Alert severity={msg.ok ? 'success' : 'error'} sx={{ mt: 1 }}>{msg.text}</Alert>}
    </Box>
  );
}
