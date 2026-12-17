import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import ConfigIqNavIcon from './ConfigIqNavIcon';

describe('console nav icon', () => {
  it('is monochrome and inherits the console icon colour', () => {
    const svg = renderToStaticMarkup(<ConfigIqNavIcon style={{ width: 14, height: 14 }} />);

    expect(svg).toContain('fill="currentColor"');
    expect(svg).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(svg).toContain('viewBox="0 0 200 200"');
    expect(svg).toContain('aria-hidden="true"');
  });

  it('takes the size and colour the console passes it', () => {
    const svg = renderToStaticMarkup(
      <ConfigIqNavIcon style={{ width: 14, height: 14, color: 'rgb(1, 2, 3)' }} />,
    );

    expect(svg).toContain('width:14px');
    expect(svg).toContain('height:14px');
    expect(svg).toContain('color:rgb(1, 2, 3)');
  });
});
