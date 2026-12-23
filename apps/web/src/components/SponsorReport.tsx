import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography } from '@mui/material';
import type { SponsorDay, SponsorRow } from '@cricstudio/shared';
import type { StudioClient } from '../lib/studioClient';

const time = (s: number) => `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)} h ` : ''}${Math.floor((s % 3600) / 60)} min ${s % 60} s`;
/** quoted for CSV; a leading = + - @ would run as a formula in Excel */
const cell = (v: string | number) => `"${String(typeof v === 'string' && /^[=+\-@\t]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;

export function SponsorReport({ client, onClose }: { client: StudioClient; onClose: () => void }) {
  const [days, setDays] = useState<SponsorDay[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState('');
  useEffect(() => {
    client.call('sponsors:report').then((r) => setDays(r.days), (e) => setError(e.message));
  }, [client]);
  const rows = useMemo(() => {
    const sum = new Map<string, SponsorRow>();
    for (const d of days ?? [])
      if (!day || d.day === day)
        for (const r of d.rows) {
          const x = sum.get(r.name) ?? { name: r.name, seconds: 0, views: 0 };
          sum.set(r.name, { ...x, seconds: x.seconds + r.seconds, views: x.views + r.views });
        }
    return [...sum.values()].sort((a, b) => b.seconds - a.seconds);
  }, [days, day]);
  const download = () => {
    const lines = [['Day', 'Sponsor', 'Seconds on screen', 'Times shown'], ...(days ?? []).filter((d) => !day || d.day === day).flatMap((d) => d.rows.map((r) => [d.day, r.name, r.seconds, r.views]))];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff', lines.map((l) => l.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
    a.download = `sponsor-report${day ? `-${day}` : ''}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Sponsor report</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>Time each sponsor line was on screen while you were live. Previews are not counted. The last 90 show days are kept.</Typography>
        {error && <Alert severity="error">{error}</Alert>}
        {days && !days.length && <Alert severity="info">Nothing yet. Put the sponsor banner on air during a live show.</Alert>}
        {!!days?.length && (
          <>
            <TextField select SelectProps={{ native: true }} label="Show day" InputLabelProps={{ shrink: true }} value={day} onChange={(e) => setDay(e.target.value)}>
              <option value="">All days</option>
              {[...days].reverse().map((d) => <option key={d.day}>{d.day}</option>)}
            </TextField>
            <Table size="small" sx={{ mt: 1 }}>
              <TableHead><TableRow><TableCell>Sponsor</TableCell><TableCell align="right">On screen</TableCell><TableCell align="right">Times shown</TableCell></TableRow></TableHead>
              <TableBody>{rows.map((r) => <TableRow key={r.name}><TableCell>{r.name}</TableCell><TableCell align="right">{time(r.seconds)}</TableCell><TableCell align="right">{r.views}</TableCell></TableRow>)}</TableBody>
            </Table>
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ p: 2 }}>
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" disabled={!days?.length} onClick={download}>Download CSV</Button>
      </DialogActions>
    </Dialog>
  );
}
