import { mount } from 'svelte';
import App from './App.svelte';
import './layout/style.css';

mount(App, { target: document.getElementById('app')! });
