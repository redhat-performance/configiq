const extensions = [
  { type: 'app.area', properties: { id: 'configiq', featureFlags: [] } },
  { type: 'app.navigation/section', properties: {
    id: 'community-plugins', title: 'Community plugins', group: '9_plugins',
  } },
  { type: 'app.navigation/href', properties: {
    id: 'configiq', title: 'ConfigIQ', href: '/configiq', path: '/configiq/*', section: 'community-plugins',
  } },
  { type: 'app.route', properties: {
    path: '/configiq/*', component: () => import('./ConfigIQPage'),
  } },
];
export default extensions;
