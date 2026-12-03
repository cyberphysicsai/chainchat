export const destinations = [
  { id: 'parent', label: 'Fixture workspace', icon: '🧭', order: 0 },
  { id: 'alpha', parent: 'parent', label: 'Fixture alpha', icon: '🔭', order: 1 },
  { id: 'beta', parent: 'parent', label: 'Fixture beta', icon: '🎯', order: 2 },
];

export default {
  id: 'sidebar-fixture',
  activate(host) {
    const close = [];
    for (const { id, label, ...navigation } of destinations) {
      close.push(host.ui.registerPage({
        id,
        label,
        mount(container) {
          const heading = document.createElement('h1');
          heading.textContent = label + ' loaded';
          container.replaceChildren(heading);
          return { dispose: () => heading.remove() };
        },
      }));
      close.push(host.ui.registerNavigation({
        ...navigation,
        id,
        label,
        page: { id },
        defaultVisible: navigation.parent === undefined,
      }));
    }
    return () => close.reverse().forEach(dispose => dispose());
  },
};
