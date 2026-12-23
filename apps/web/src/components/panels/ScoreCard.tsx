import { useEffect, useState } from 'react';
import { Alert, Box, Button, Stack, Typography } from '@mui/material';
import { api } from '../../lib/api';
import type { StudioClient } from '../../lib/studioClient';
import { Icon } from '../Icon';

/** Opens the phone scoring pad and puts the hand-scored match on air. */
export function ScoreCard({ client, hostToken }: { client: StudioClient; hostToken: string }) {
  const st = client.state!;
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api.invite(st.id, hostToken).then((r) => setLink(`${location.origin}/score/${r.scorerToken}`), (e) => setError(e.message));
  }, [st.id, hostToken]);
  const key = `manual:${st.id}`;
  return (
    <Box sx={{ p: 2, border: 1, borderColor: 'divider', borderRadius: 1.5 }}>
      <Typography variant="subtitle2">Score a local match</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        {st.manualMatch ?? 'For club, school and street cricket. Send the link to whoever is scoring; it opens on any phone.'}
      </Typography>
      {error && <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert>}
      <Stack direction="row" gap={1} flexWrap="wrap">
        {st.manualMatch && st.matchKey !== key && <Button variant="contained" onClick={() => void client.patch({ matchKey: key })}>Use in the studio</Button>}
        <Button variant="outlined" startIcon={<Icon name="open_in_new" />} disabled={!link} href={link} target="_blank" rel="noreferrer">Open scoring pad</Button>
        <Button startIcon={<Icon name="content_copy" />} disabled={!link} onClick={() => void navigator.clipboard.writeText(link).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1600)))}>{copied ? 'Copied' : 'Copy link'}</Button>
      </Stack>
    </Box>
  );
}
