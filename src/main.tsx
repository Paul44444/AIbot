import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import "./utils/posthog";
//import "./lib/posthog"

import posthog from "posthog-js";

posthog.init(
    "phc_1HiV35YJIIU8z4K0tp4SCkviladPieFdmj3nHh1k8Ns",
    {
        api_host: "https://eu.posthog.com",
        capture_pageview: true
    }
);

// ?eval opens the validation page for patient mode instead of the app.
const EvalPage = lazy(() => import('./components/EvalPage.tsx'))
const evalPage = new URLSearchParams(location.search).has('eval')
// ?oxford: Oxford's professors by research theme (a page of its own, not part of the app).
const OxfordPage = lazy(() => import('./components/OxfordPage.tsx'))
const oxfordPage = new URLSearchParams(location.search).has('oxford')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {evalPage ? <Suspense fallback={null}><EvalPage /></Suspense>
      : oxfordPage ? <Suspense fallback={null}><OxfordPage /></Suspense> : <App />}
  </StrictMode>,
)
