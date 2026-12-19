# Workforce Hub — AI-Agent HR Platform

[简体中文](README.md) | **English**

[![Java](https://img.shields.io/badge/Java-17-orange)](https://www.oracle.com/java/)
[![Spring Boot](https://img.shields.io/badge/Spring%20Boot-3.x-6DB33F)](https://spring.io/projects/spring-boot)
[![Vue](https://img.shields.io/badge/Vue-3-4FC08D)](https://vuejs.org/)
[![AI Agent](https://img.shields.io/badge/AI-Agent-8B5CF6)](#highlights)
[![License](https://img.shields.io/badge/License-MIT-blue)](LICENSE.md)

> **English**: A self-hosted HR & collaboration platform for SMBs — Spring Boot 3 modular monolith + Vue 3 frontends, embedding AI Agents (approval pre-check, RAG Q&A, proactive reminders) into attendance, leave, approvals, org and IM workflows.
>
> **中文**：面向中小企业的私有化部署智能人事协同平台 —— Spring Boot 模块化单体 + Vue3 前端，将 AI Agent（审批预审、RAG 知识问答、主动提醒）深度嵌入考勤、假期、审批、组织、消息等业务链路。

Unlike traditional HR systems that only store records, the Agent here is not a single chatbot, but a configurable platform combining **model configuration + prompt templates + tool bindings + knowledge base bindings + triggers + permission auditing**:

- **Approval pre-check**: the Agent acts as a node in the approval workflow — hard-rule violations are rejected automatically, low-confidence cases are routed to humans for review
- **RAG knowledge Q&A**: mention @Agent in a conversation to search authorized knowledge bases and answer with context
- **Proactive reminders**: scheduled notifications for abnormal clock-ins, overdue approvals and other key events

## Highlights

- **Agent as a platform**: models, prompts, tools, knowledge bases and triggers are configured independently, with multiple Agents and three-line permission scoping
- **Workflow-driven**: Flowable powers the full leave / comp-time / overtime / offboarding approval flows
- **Modular monolith**: simple as a monolith in code, deployed with separate `api` / `worker` roles at runtime
- **Self-hosted by design**: one-command orchestration with Nginx + Spring Boot + MySQL + PostgreSQL(pgvector) + Redis + MinIO

## Modules

| Module | Capabilities |
|--------|--------------|
| Organization & People | Department tree, employee profiles, reporting lines, roles & permissions, employee lifecycle state machine |
| Attendance | Clock-in, attendance groups, work calendars, shifts, scheduling, anomaly calculation |
| Leave | Annual leave / comp-time balances, grant / deduction / carry-over, validity periods |
| Requests & Approvals | Full leave / comp-time / overtime / offboarding flows powered by Flowable |
| Collaboration | Direct messages, groups, org groups, business groups, @Agent |
| Agent Platform | Agent create / publish / disable, tool bindings, knowledge base RAG, multiple triggers, three-line permission scoping |
| Document Center | Cloud drive folders, attachments, knowledge base ingestion (pgvector retrieval) |
| Reports | Personal / team attendance, leave, scheduling and anomaly analytics |
| System Settings | Clock-in rules, approval templates, dictionaries, Agent templates, connector management |

## Tech Stack

| Layer | Technology |
|-------|------------|
| Backend | Java 17, Spring Boot 3.x, Spring Security (Session + Redis), MyBatis, Flowable, Spring AI, WebSocket (STOMP), Flyway |
| Admin Console | Vue3 + TypeScript + Vite + Pinia |
| Employee Workspace (dev & approval acceptance) | `hub-web`: Vue3 + TypeScript + Vite + Pinia; the desktop app reuses the same UI |
| Storage | MySQL 8 (primary database), PostgreSQL + pgvector (RAG vector search), Redis (sessions / cache), MinIO (object storage) |

### Architecture

```
employee-web / admin-web ─> Nginx ─┐
hub-web (local dev) ────> Vite proxy ─┴─> Spring Boot modular monolith ─> MySQL
                             │  ├─ auth/org/workflow/attendance/leave
                             │  ├─ im/contact/file/ragflow
                             │  └─ agent/plugin/system/common
                             ├─> PostgreSQL + pgvector (vector search)
                             ├─> Redis (sessions / cache)
                             └─> MinIO (file storage)
```

The codebase stays a simple monolith; at runtime the same image runs as different roles via startup arguments: `SPRING_PROFILES_ACTIVE=api` (HTTP / WebSocket) and `worker` (Agent jobs, knowledge ingestion, scheduled tasks).

## Quick Start

### One-Command Docker Compose Deployment

```bash
cp deploy/deploy.env.example deploy/deploy.env   # fill in database, MinIO, etc.
docker compose --env-file deploy/deploy.env up -d --build
```

The default image still serves the legacy `employee-web` (`/`) and the admin console (`/admin/`), and **does not include `hub-web`**. For new approval development and acceptance, use the Employee Workspace below instead of the legacy entry. See [docs/部署与交付/部署与初始化.md](docs/部署与交付/部署与初始化.md) for details (Chinese).

### Local Development

```bash
cp .env.example .env                # backend reads root .env on startup

(cd server && mvn spring-boot:run)   # backend, default port 8080
```

After the backend is up, start the frontends from the repo root in separate terminals:

```bash
(cd hub-web && npm ci && npm run dev)     # Employee Workspace, 127.0.0.1:5174
(cd admin-web && npm ci && npm run dev)   # Admin Console, localhost:5173
```

Log in at the [Employee Workspace](http://127.0.0.1:5174/#/login) and open "Approvals" to submit leave or missing-clock requests. Run `employee-web` only when maintaining the legacy frontend; it shares port 5174 with `hub-web` by default and both cannot run on the default port at once.

> Environment files contain placeholders only. Real passwords and keys live in your local `.env` or `deploy/deploy.env` and are never committed.

## Documentation

- [docs/说明.md](docs/说明.md) — documentation index (product, architecture, API, deployment, dev logs)
- [docs/部署与交付/部署与初始化.md](docs/部署与交付/部署与初始化.md) — deployment guide
- [docs/产品与业务/项目介绍.md](docs/产品与业务/项目介绍.md) — full project overview (innovations, competitor comparison, deployment plan)

## License

Released under the [MIT License](LICENSE.md). Free to use, modify and distribute (including commercial use), provided the copyright and license notices are retained.
