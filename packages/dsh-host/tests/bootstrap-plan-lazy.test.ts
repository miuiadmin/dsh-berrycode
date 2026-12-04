import { describe, expect, it } from 'vitest';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  registerBerryTools,
  type DshContext,
  type DshToolDefinition,
} from '../src/index.js';

describe('V2-R03 bootstrapPlan dynamic evaluation', () => {
  it('re-evaluates berry_plan description and action enum when bootstrap availability changes after registration', () => {
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);
    const registered: DshToolDefinition[] = [];
    const ctx = {
      tools: {
        register: (def: DshToolDefinition) => {
          registered.push(def);
          return () => undefined;
        },
      },
    } as unknown as DshContext;
    let bootstrap = false;
    const dispose = registerBerryTools(ctx, service, state, { bootstrapPlanTool: () => bootstrap });
    const plan = registered.find((d) => d.name === 'berry_plan')!;
    const actionEnum = () => (plan.parameters as { properties: { action: { enum: readonly string[] } } }).properties.action.enum;
    expect(actionEnum()).not.toContain('start');
    expect(plan.description).not.toMatch(/\bstart\b.*no run is active/i);
    bootstrap = true; // hasWebApp probe resolved late: no slash-command channel
    expect(actionEnum()).toContain('start');
    expect(plan.description).toMatch(/\bstart\b.*no run is active/i);
    bootstrap = false;
    expect(actionEnum()).not.toContain('start');
    expect(plan.description).not.toMatch(/\bstart\b.*no run is active/i);
    dispose();
  });
});
