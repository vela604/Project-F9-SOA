/**
 * S19 Glossary panel: searchable aerospace definitions.
 */

import { GLOSSARY_ENTRIES, searchGlossary } from '../glossary-data.js';
import { el, section } from './dom.js';

export const glossaryPanel = {
  id: 'glossary',
  title: 'Glossary',
  icon: '📚',
  category: 'reference',
  defaultDock: 'right',
  defaultVisible: false,
  defaultCollapsed: false,
  defaultOrder: 90,
  render(container, ctx) {
    const box = section(container, 'Aerospace Glossary');
    const search = el(box, 'input', {
      type: 'search',
      class: 'ui-search',
      placeholder: 'search term, category or definition…',
      spellcheck: 'false',
    });
    const count = el(box, 'div', { class: 'ui-muted', text: '' });
    const list = el(box, 'div', { class: 'ui-glossary' });
    box.append(search, count, list);
    container.append(box);

    function renderList() {
      const entries = searchGlossary(search.value);
      count.textContent = `${entries.length} of ${GLOSSARY_ENTRIES.length} terms`;
      list.replaceChildren();
      for (const entry of entries) {
        const item = el(list, 'article', { class: 'ui-glossary-item' });
        item.append(el(item, 'b', { text: entry.term }));
        item.append(el(item, 'span', { class: 'ui-glossary-category', text: entry.category }));
        item.append(el(item, 'p', { text: entry.definition }));
        list.append(item);
      }
      if (entries.length === 0) list.append(el(list, 'div', { class: 'ui-muted', text: 'no matching terms' }));
    }

    search.addEventListener('input', renderList);
    renderList();
  },
};

export default glossaryPanel;
