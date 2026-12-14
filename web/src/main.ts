import { mount } from 'svelte';
import './styles.css';
import App from './App.svelte';

try {
  const saved = window.localStorage.getItem('aeo.theme');
  document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
} catch {
  document.documentElement.dataset.theme = 'dark';
}

const target = document.getElementById('app');
if (!target) {
  throw new Error('AEO dashboard could not find the #app mount element.');
}

mount(App, { target });
