FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS builder
ARG TARGETOS=linux
ARG TARGETARCH
WORKDIR /src
COPY go.mod ./
COPY *.go ./
COPY web ./web
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/roomdrop .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=builder /out/roomdrop /app/roomdrop
ENV ADDR=:9444 \
    DATA_DIR=/app/data \
    ROOM_TTL_SECONDS=7200 \
    FILE_TTL_SECONDS=600 \
    MAX_IMAGE_BYTES=20971520 \
    MAX_FILE_BYTES=104857600 \
    MAX_TOTAL_BYTES=2147483648
EXPOSE 9444
VOLUME ["/app/data"]
ENTRYPOINT ["/app/roomdrop"]
