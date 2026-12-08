import type { Routes } from '@angular/router';
import { CallDetailPage } from './calls/call-detail/call-detail';
import { CallListPage } from './calls/call-list/call-list';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'calls' },
  { path: 'calls', component: CallListPage, title: 'Calls · phone-agent' },
  { path: 'calls/:id', component: CallDetailPage, title: 'Call · phone-agent' },
  { path: '**', redirectTo: 'calls' },
];
