import { codeownerTiers } from './importers/codeowners.js';
import { depcruiseRules } from './importers/depcruise.js';
import { eslintRules } from './importers/eslint.js';
import { ruleFileLocks } from './importers/rulefiles.js';
import { e2eJourneys } from './producers/journeys.js';
import { testSpecs } from './producers/specs.js';
import type { Producer } from './schema.js';

/** Every proposal source, in the order a scan runs them: rules imported from other tools first. */
export const PRODUCERS: Producer[] = [depcruiseRules, eslintRules, ruleFileLocks, testSpecs, e2eJourneys, codeownerTiers];
