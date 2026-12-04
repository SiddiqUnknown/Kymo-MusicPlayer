import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/glassmorphism.css';
import './styles/mobile.css';
import { setupTauriBridge } from './services/tauriBridge';

// Initialize Tauri bridge if running in Tauri
setupTauriBridge();

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
