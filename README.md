# Workforce Hub — 智能人事协同平台

**简体中文** | [English](README.en.md)

[![Java](https://img.shields.io/badge/Java-17-orange)](https://www.oracle.com/java/)
[![Spring Boot](https://img.shields.io/badge/Spring%20Boot-3.x-6DB33F)](https://spring.io/projects/spring-boot)
[![Vue](https://img.shields.io/badge/Vue-3-4FC08D)](https://vuejs.org/)
[![AI Agent](https://img.shields.io/badge/AI-Agent-8B5CF6)](#核心亮点)
[![License](https://img.shields.io/badge/License-MIT-blue)](LICENSE.md)

> **中文**：面向中小企业的私有化部署智能人事协同平台 —— Spring Boot 模块化单体 + Vue3 前端，将 AI Agent（审批预审、RAG 知识问答、主动提醒）深度嵌入考勤、假期、审批、组织、消息等业务链路。
>
> **English**: A self-hosted HR & collaboration platform for SMBs — Spring Boot 3 modular monolith + Vue 3 frontends, embedding AI Agents (approval pre-check, RAG Q&A, proactive reminders) into attendance, leave, approvals, org and IM workflows.

区别于只做信息记录的传统 HR 系统，这里的 Agent 不是单一的聊天机器人，而是**模型配置 + Prompt 模板 + 工具绑定 + 知识库绑定 + 触发器 + 权限审计**的组合平台：

- **审批预审**：Agent 作为审批流节点，硬规则违规自动驳回，低置信度转人工复核
- **RAG 知识问答**：会话中 @Agent，按授权空间检索知识库并结合上下文回答
- **主动提醒**：异常打卡、审批超时等关键节点定时推送通知

## 核心亮点

- **Agent 平台化**：模型、提示词、工具、知识库、触发器独立配置，支持多 Agent 与三线裁剪权限
- **审批流驱动**：Flowable 引擎承载请假 / 调休 / 加班 / 离职等全流程
- **模块化单体**：代码层面保持单体简单性，运行层面通过 `api` / `worker` 角色分离部署
- **完整私有化**：Nginx + Spring Boot + MySQL + PostgreSQL(pgvector) + Redis + MinIO 一键编排

## 功能模块

| 模块 | 功能要点 |
|------|---------|
| 组织与人员 | 部门树、员工档案、上下级关系、角色权限、员工全生命周期状态机 |
| 考勤管理 | 打卡、考勤组、工作日历、班次、排班、异常计算 |
| 假期管理 | 年假/调休余额、发放/扣减/结转、有效期管理 |
| 申请与审批 | 请假/调休/加班/离职全流程，Flowable 引擎驱动 |
| 协同沟通 | 私聊、群组、组织群、业务群、@Agent |
| Agent 平台 | Agent 创建/发布/停用、工具绑定、知识库 RAG、多触发器、三线裁剪权限 |
| 文档中心 | 云盘文件夹、附件管理、知识库入库（pgvector 向量检索） |
| 统计报表 | 个人/团队考勤、请假、排班、异常分析 |
| 系统配置 | 打卡规则、审批模板、字典管理、Agent 模板、连接器管理 |

## 技术栈

| 层 | 技术 |
|----|------|
| 后端 | Java 17、Spring Boot 3.x、Spring Security（Session + Redis）、MyBatis、Flowable、Spring AI、WebSocket (STOMP)、Flyway |
| 管理后台 | Vue3 + TypeScript + Vite + Pinia |
| 员工工作台（开发与审批验收） | `hub-web`：Vue3 + TypeScript + Vite + Pinia；桌面端沿用同一套界面 |
| 存储 | MySQL 8（主业务库）、PostgreSQL + pgvector（RAG 向量检索）、Redis（会话/缓存）、MinIO（对象存储） |

### 架构总览

```
employee-web / admin-web ─> Nginx ─┐
hub-web（本地开发）─────> Vite 代理 ─┴─> Spring Boot 模块化单体 ─> MySQL
                             │  ├─ auth/org/workflow/attendance/leave
                             │  ├─ im/contact/file/ragflow
                             │  └─ agent/plugin/system/common
                             ├─> PostgreSQL + pgvector（向量检索）
                             ├─> Redis（会话/缓存）
                             └─> MinIO（文件存储）
```

代码层面保持单体简单性，运行层面通过同一镜像不同启动参数分离角色：`SPRING_PROFILES_ACTIVE=api`（HTTP/WebSocket）与 `worker`（Agent 任务、知识入库、定时任务）。

## 快速开始

### Docker Compose 一键部署

```bash
cp deploy/deploy.env.example deploy/deploy.env   # 填写数据库、MinIO 等配置
docker compose --env-file deploy/deploy.env up -d --build
```

默认镜像仍托管兼容员工端 `employee-web`（`/`）和管理后台（`/admin/`），**不包含 `hub-web`**。新建审批的开发与验收请用下方的员工工作台，不使用兼容入口。详细步骤见 [docs/部署与交付/部署与初始化.md](docs/部署与交付/部署与初始化.md)。

### 本地开发

```bash
cp .env.example .env                # 后端启动时自动读取根目录 .env

(cd server && mvn spring-boot:run)   # 后端，默认 8080
```

后端启动后，在不同终端从仓库根目录启动对应前端：

```bash
(cd hub-web && npm ci && npm run dev)     # 员工工作台，127.0.0.1:5174
(cd admin-web && npm ci && npm run dev)   # 管理后台，localhost:5173
```

从 [员工工作台登录](http://127.0.0.1:5174/#/login)，进入「审批」发起请假、补卡等申请。维护兼容端时再运行 `employee-web`；它与 `hub-web` 默认都占用 5174，不能用默认端口同时启动。

> 环境变量只存占位值，真实密码与密钥只保存在本地 `.env` 或 `deploy/deploy.env`，不会提交到仓库。

## 文档

- [docs/说明.md](docs/说明.md) — 文档总索引（产品、架构、接口、部署、开发日志）
- [docs/部署与交付/部署与初始化.md](docs/部署与交付/部署与初始化.md) — 部署手册
- [docs/产品与业务/项目介绍.md](docs/产品与业务/项目介绍.md) — 完整项目介绍（创新点、竞品对比、部署方案）

## 许可证

本项目基于 [MIT License](LICENSE.md) 开源，可自由使用、修改、分发（包括商业用途），只需保留版权声明与许可声明。
