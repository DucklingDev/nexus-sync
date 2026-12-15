FROM golang:1.22-alpine AS builder
WORKDIR /src
COPY apps/server/go.mod ./apps/server/
WORKDIR /src/apps/server
RUN go mod download
COPY apps/server/ ./
RUN CGO_ENABLED=0 go build -o /out/nexus-server ./cmd/nexus-server

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=builder /out/nexus-server /app/nexus-server
VOLUME ["/data"]
ENV NEXUS_ADDR=":8787"
ENV NEXUS_DATA_DIR="/data"
EXPOSE 8787
ENTRYPOINT ["/app/nexus-server"]
