import { expect, it } from 'vitest';
import warmup from '../../../backend/api/VocadbRecommender/Services/ApiWarmupService.cs?raw';
import { APPEND_HOME_PAGE_SIZE, FIRST_HOME_PAGE_SIZE } from './homeFeedModel';

// The API's own test compares every condition, but a web-only change does not run it.
it('asks for the popular pages the API keeps ready', () => {
  expect(warmup).toContain(`PopularPage(0, ${FIRST_HOME_PAGE_SIZE});`);
  expect(warmup).toContain(`PopularPage(${FIRST_HOME_PAGE_SIZE}, ${APPEND_HOME_PAGE_SIZE});`);
});
