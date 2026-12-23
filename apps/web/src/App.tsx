import { Suspense, createContext, lazy, useContext, useMemo, useState, type ComponentType } from 'react';
import { Box, CircularProgress, CssBaseline, ThemeProvider, type PaletteMode } from '@mui/material';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { prefs } from './lib/storage';
import { Dashboard } from './pages/Dashboard';
import { makeTheme } from './theme';

/**
 * Studio pages carry the compositor, three.js and WebRTC, so they load only when opened.
 * If the chunk is gone because the site was redeployed since this tab opened, reload once.
 */
const page = (load: () => Promise<ComponentType>) =>
  lazy(async () => {
    try {
      const Page = await load();
      sessionStorage.removeItem('chunkReload');
      return { default: Page };
    } catch (e) {
      if (sessionStorage.getItem('chunkReload')) throw e;
      sessionStorage.setItem('chunkReload', '1');
      location.reload();
      return new Promise<never>(() => undefined);
    }
  });
const Studio = page(() => import('./pages/Studio').then((m) => m.Studio));
const Join = page(() => import('./pages/Join').then((m) => m.Join));
const Score = page(() => import('./pages/Score').then((m) => m.Score));
const Team = page(() => import('./pages/Team').then((m) => m.Team));
const Program = page(() => import('./pages/Program').then((m) => m.Program));

const Loading = () => (
  <Box role="status" aria-label="Loading" sx={{ display: 'grid', placeItems: 'center', minHeight: '100vh' }}>
    <CircularProgress />
  </Box>
);

const ModeCtx = createContext<{ mode: PaletteMode; toggle: () => void }>({ mode: 'light', toggle: () => {} });
export const useColorMode = () => useContext(ModeCtx);

export function App() {
  const sys = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const [mode, setMode] = useState<PaletteMode>(prefs.get('mode', sys));
  const theme = useMemo(() => makeTheme(mode), [mode]);
  const ctx = useMemo(
    () => ({
      mode,
      toggle: () =>
        setMode((m) => {
          const n = m === 'dark' ? 'light' : 'dark';
          prefs.set('mode', n);
          return n;
        }),
    }),
    [mode],
  );
  return (
    <ModeCtx.Provider value={ctx}>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <BrowserRouter>
          <ErrorBoundary>
          <Suspense fallback={<Loading />}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/studio/:id" element={<Studio />} />
            <Route path="/join/:token" element={<Join />} />
            <Route path="/score/:token" element={<Score />} />
            <Route path="/team/:token" element={<Team />} />
            <Route path="/program/:id" element={<Program />} />
          </Routes>
          </Suspense>
          </ErrorBoundary>
        </BrowserRouter>
      </ThemeProvider>
    </ModeCtx.Provider>
  );
}
