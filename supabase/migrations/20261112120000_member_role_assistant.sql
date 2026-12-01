-- Migration: member_role_assistant (issue #288)
-- Design of record: docs/superpowers/specs/2026-11-11-mcp-companion-design.md
--
-- Adds the role an approved assistant member holds. It is alone in this file on
-- purpose: a new enum value cannot be used in the transaction that adds it.
--
-- EXPAND-ONLY (ADR 0015). No row carries the value until the approval RPC
-- ships, so the currently deployed app never reads it.
alter type public.member_role add value 'assistant';
