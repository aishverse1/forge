import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';

/** Custom search attributes, so the Temporal UI can filter runs: ForgeStage = "review-1", ForgeOutcome = "escalated". */
export const STAGE = defineSearchAttributeKey('ForgeStage', SearchAttributeType.KEYWORD);
export const OUTCOME = defineSearchAttributeKey('ForgeOutcome', SearchAttributeType.KEYWORD);
export const TICKET = defineSearchAttributeKey('ForgeTicket', SearchAttributeType.KEYWORD);
export const ALL = [STAGE, OUTCOME, TICKET];
