# Complete Technology Stack & Architecture Inventory

## 1. System Topology Overview

```mermaid
graph TB
    subgraph Clients["Client Layer"]
        D2C["mubryx-d2c (React Native / Expo SDK 57)"]
        ADMIN["mubryx-Admin (Next.js 16.3 App Router)"]
        CUST["Mubryx-App (Customer Mobile App)"]
    end

    subgraph Edge["Edge & Reverse Proxy Layer"]
        CF["Cloudflare CDN & DDoS Protection"]
        NGINX["Nginx Gateway (api.mubryx.com)"]
    end

    subgraph Backend["Application Server Layer (Mubryx-Server)"]
        FASTIFY["NestJS 11 + Fastify 5 Gateway (:3000)"]
        WS["Socket.IO Gateway (:3000)"]
        BULLMQ["BullMQ Distributed Worker"]
    end

    subgraph Data["Persistence & Caching Layer"]
        REDIS[("Redis Cache & PubSub (:6380)")]
        POSTGRES[("Neon PostgreSQL Serverless")]
    end

    subgraph External["External Integrations"]
        SMS1["ShreeSMS (Primary DLT SMS)"]
        SMS2["2Factor (Secondary DLT SMS)"]
        F2S["Fast2SMS (Transactional DLT)"]
        WASABI["Wasabi S3 Cloud Storage"]
        FCM["Firebase Cloud Messaging (FCM)"]
        EXPO_PUSH["Expo Push Service"]
        RZP["Razorpay Payment Gateway"]
    end

    D2C -->|HTTPS / REST API| NGINX
    D2C -->|WebSocket| WS
    ADMIN -->|HTTPS / REST Proxy| NGINX
    CUST -->|HTTPS / REST API| NGINX

    NGINX --> FASTIFY
    FASTIFY --> REDIS
    FASTIFY --> POSTGRES
    FASTIFY --> BULLMQ
    BULLMQ --> REDIS
    WS --> REDIS

    FASTIFY --> SMS1
    FASTIFY --> SMS2
    FASTIFY --> F2S
    FASTIFY --> WASABI
    FASTIFY --> FCM
    FASTIFY --> EXPO_PUSH
    FASTIFY --> RZP
```

## 2. Technology Stack Inventory

| Component | Repository | Framework / Library | Version | Role / Runtime |
| :--- | :--- | :--- | :--- | :--- |
| **Backend Core** | `Mubryx-Server` | NestJS + Fastify Platform | NestJS 11.0.1, Fastify 5.11.3 | Node.js v24.16.0 |
| **Database ORM** | `Mubryx-Server` | Prisma with `@prisma/adapter-pg` | Prisma 7.9.1, pg 8.23.0 | Neon PostgreSQL Serverless |
| **In-Memory Cache & Queue**| `Mubryx-Server` | ioredis + BullMQ | ioredis 6.0.0, BullMQ 6.3.4 | Redis Server 7.x (:6380) |
| **WebSockets** | `Mubryx-Server` | `@nestjs/platform-socket.io` | Socket.IO 4.8.3 | Real-time push notifications & live ops |
| **Logging & Tracing** | `Mubryx-Server` | `nestjs-pino`, `pino-http` | Pino 10.3.1 | Structured JSON logging with PII masking |
| **Admin Dashboard** | `mubryx-Admin` | Next.js App Router | Next.js 16.3.0, React 19.2.8 | Turbopack SSR + Edge Route Handlers (:3002) |
| **Field Technician App** | `mubryx-d2c` | Expo / React Native | Expo 57.0.31, RN 0.86.3 | Android / iOS / Web SPA (:8081) |
| **State Management** | `mubryx-d2c` | Zustand + TanStack Query | Zustand 5.0, Query 5.59 | Client state cache + offline queue |
| **File Storage** | `Mubryx-Server` | `@aws-sdk/client-s3` + Fastify Static | AWS SDK v3 | Wasabi S3 + Local Disk fallback |
| **Telecom / SMS Gateways** | `Mubryx-Server` | Native HTTPS Dispatcher | Dual-Dispatch | ShreeSMS + 2Factor + Fast2SMS DLT |

---

## 3. Potential Single Points of Failure & Architecture Bottlenecks

1. **Single Node Process**: The production backend runs as a single PM2 fork (`mubryx-api`, PID 518859 on EC2 t3.small). It does not leverage Node.js cluster mode or multi-core concurrency.
2. **Neon Connection Limits**: Neon PostgreSQL free/starter tier has strict connection quotas (typically 20-50 pooled connections). Under sudden spikes, connection starvation (`Too many clients already`) is the primary failure vector.
3. **Local Disk Storage Mirror**: When Wasabi S3 returns `PoorAccountStanding` (trial expired), uploads fall back to local EC2/laptop disk. Multi-instance scaling is blocked until object storage is restored with active billing.
4. **Fastify Multipart Memory Threshold**: Camera uploads from mobile devices can exceed 5-10MB each. Concurrently processing 50+ multipart image uploads will consume 500MB+ of Node heap memory, triggering Garbage Collection (GC) pauses and Event Loop lag.

