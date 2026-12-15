FROM node:22-alpine AS console-builder
WORKDIR /src
COPY tsconfig.base.json ./
COPY apps/console/package.json ./apps/console/
WORKDIR /src/apps/console
RUN npm install --no-audit --no-fund
COPY apps/console/ ./
RUN npm run build

FROM golang:1.22-alpine AS server-builder
WORKDIR /src
COPY apps/server/go.mod apps/server/go.sum ./apps/server/
WORKDIR /src/apps/server
RUN go mod download
COPY apps/server/ ./
RUN CGO_ENABLED=0 go build -o /out/nexus-server ./cmd/nexus-server

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=server-builder /out/nexus-server /app/nexus-server
COPY --from=console-builder /src/apps/console/dist /app/console
VOLUME ["/data"]
ENV NEXUS_ADDR=":8787"
ENV NEXUS_DATA_DIR="/data"
ENV NEXUS_CONSOLE_DIR="/app/console"
EXPOSE 8787
ENTRYPOINT ["/app/nexus-server"]
