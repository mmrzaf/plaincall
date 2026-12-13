import { describe, expect, it } from 'vitest';
import { parseBrand } from './brand';

describe('parseBrand', () => {
  it('defaults to PlainCall without a brand', () => {
    expect(parseBrand(undefined)).toEqual({ name: 'PlainCall', notice: '', logo: '' });
    expect(parseBrand('not json')).toEqual({ name: 'PlainCall', notice: '', logo: '' });
  });

  it('reads what the server wrote', () => {
    expect(parseBrand('{"name":"Northwind","notice":"Staff only.","logo":"/brand/logo?v=1"}')).toEqual({
      name: 'Northwind',
      notice: 'Staff only.',
      logo: '/brand/logo?v=1',
    });
  });

  it('takes a logo only from the server', () => {
    expect(parseBrand('{"name":"X","logo":"https://elsewhere.example/logo.png"}').logo).toBe('');
  });
});
