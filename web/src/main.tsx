import React from 'react';
import { createRoot } from 'react-dom/client';
import type { UiModule } from './ports';
import './style.css';
const discovered = import.meta.glob<{ default: UiModule }>(['./widget/index.tsx', './operator/index.tsx'], { eager: true });
const modules = Object.entries(discovered).sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value.default);
function App() {
  return <main><h1>ukassa</h1>{modules.length ? modules.map(({ id, title, component: Component }) => <section key={id}><h2>{title}</h2><Component /></section>) : <p>Магазин пока недоступен. Попробуйте позже.</p>}</main>;
}
createRoot(document.getElementById('root')!).render(<App />);
