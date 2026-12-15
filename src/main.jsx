import React from 'react';
import { createRoot } from 'react-dom/client';
import BetaDashboard from '../beta_dashboard.jsx';

// One dashboard, no query-param routes (Nick, Dec 15 2026: ?original, ?posthog,
// ?beta removed). Tabs are hash links (#visitors, #signup, … #aeo).
createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BetaDashboard />
  </React.StrictMode>
);
