import { useState } from 'react';
import { Button, Menu, MenuItem } from '@mui/material';
import { account, useAccount } from '../lib/account';
import { AccountDialog } from './AccountDialog';
import { Icon } from './Icon';

export function AccountButton({ onChange }: { onChange: () => void }) {
  const a = useAccount();
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  return (
    <>
      <Button startIcon={<Icon name="account_circle" />} onClick={(e) => (a ? setMenu(e.currentTarget) : setOpen(true))} sx={{ flexShrink: 0 }}>
        {a ? a.user.name : 'Sign in'}
      </Button>
      <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)}>
        <MenuItem disabled>{a?.user.email}</MenuItem>
        <MenuItem onClick={() => (setMenu(null), void account.signOut().then(onChange))}>Sign out</MenuItem>
      </Menu>
      {open && <AccountDialog onClose={() => (setOpen(false), onChange())} />}
    </>
  );
}
