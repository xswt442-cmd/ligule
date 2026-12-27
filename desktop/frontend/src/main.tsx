import { createRoot } from 'react-dom/client';
import { App } from './App';
import { selectClientTransport } from './bridge';
import type { Transport } from './protocol';
import './styles.css';

// 在 Electron 下走 Preload IPC；在浏览器（ligule web）下自动切换同源 WebSocket 传输。
const transport: Transport = import.meta.env.DEV && window.liguleDesktop === undefined && window.__LIGULE_TRANSPORT__ !== undefined
  ? window.__LIGULE_TRANSPORT__ : selectClientTransport();

const root = document.getElementById('root');
if (root === null) throw new Error('the page has no #root');
createRoot(root).render(<App transport={transport} />);
