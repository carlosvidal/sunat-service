-- Esquema del microservicio de emisión electrónica (SEE Del Contribuyente).

CREATE TABLE IF NOT EXISTS tenant_sunat_profiles (
    tenant_id               VARCHAR(64) PRIMARY KEY,
    ruc                     VARCHAR(11)  NOT NULL UNIQUE,
    razon_social            VARCHAR(255) NOT NULL,
    nombre_comercial        VARCHAR(255),
    domicilio_fiscal        JSONB        NOT NULL DEFAULT '{}'::jsonb,
    sol_user                VARCHAR(50)  NOT NULL,
    sol_pass_encrypted      TEXT         NOT NULL,
    cert_blob_path          VARCHAR(500) NOT NULL,
    cert_password_encrypted TEXT         NOT NULL,
    cert_valid_to           TIMESTAMPTZ,
    cert_subject            TEXT,
    client_id_encrypted     TEXT,
    client_secret_encrypted TEXT,
    ambiente                VARCHAR(12)  NOT NULL DEFAULT 'beta'
                              CHECK (ambiente IN ('beta', 'produccion')),
    webhook_url             VARCHAR(500),
    webhook_secret          TEXT,
    logo_path               VARCHAR(500),
    activo                  BOOLEAN      NOT NULL DEFAULT TRUE,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Correlativos por serie. El UPDATE ... RETURNING sobre esta fila es el lock
-- que evita numeración duplicada bajo concurrencia.
CREATE TABLE IF NOT EXISTS document_series (
    tenant_id        VARCHAR(64) NOT NULL REFERENCES tenant_sunat_profiles(tenant_id) ON DELETE CASCADE,
    tipo_comprobante VARCHAR(2)  NOT NULL,
    serie            VARCHAR(4)  NOT NULL,
    ultimo_numero    BIGINT      NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, tipo_comprobante, serie)
);

CREATE TABLE IF NOT EXISTS electronic_documents (
    id                  UUID PRIMARY KEY,
    tenant_id           VARCHAR(64)  NOT NULL REFERENCES tenant_sunat_profiles(tenant_id) ON DELETE CASCADE,
    tipo_comprobante    VARCHAR(2)   NOT NULL,
    serie               VARCHAR(4)   NOT NULL,
    correlativo         BIGINT       NOT NULL,
    nombre_archivo      VARCHAR(120) NOT NULL,
    fecha_emision       DATE         NOT NULL,
    cliente_tipo_doc    VARCHAR(1),
    cliente_num_doc     VARCHAR(15),
    cliente_razon_social VARCHAR(255),
    moneda              VARCHAR(3)   NOT NULL DEFAULT 'PEN',
    monto_total         NUMERIC(14, 2) NOT NULL DEFAULT 0,

    sunat_state         VARCHAR(20)  NOT NULL DEFAULT 'PENDIENTE'
                          CHECK (sunat_state IN ('PENDIENTE','EN_COLA_SUNAT','ACEPTADO','ACEPTADO_CON_OBSERVACIONES','RECHAZADO','EXCEPCION','ANULADO')),
    sunat_code          VARCHAR(10),
    sunat_description   TEXT,
    sunat_notes         JSONB,
    ticket              VARCHAR(60),

    xml_path            VARCHAR(500),
    cdr_path            VARCHAR(500),
    pdf_path            VARCHAR(500),

    digest_value        VARCHAR(120),
    payload             JSONB        NOT NULL,
    retry_count         INT          NOT NULL DEFAULT 0,
    last_error          TEXT,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

    UNIQUE (tenant_id, tipo_comprobante, serie, correlativo)
);

CREATE INDEX IF NOT EXISTS idx_documents_tenant_state ON electronic_documents (tenant_id, sunat_state);
CREATE INDEX IF NOT EXISTS idx_documents_fecha ON electronic_documents (tenant_id, fecha_emision DESC);
CREATE INDEX IF NOT EXISTS idx_documents_ticket ON electronic_documents (ticket) WHERE ticket IS NOT NULL;

-- Resúmenes diarios (RC) y comunicaciones de baja (RA): se procesan por ticket.
CREATE TABLE IF NOT EXISTS summary_documents (
    id                UUID PRIMARY KEY,
    tenant_id         VARCHAR(64) NOT NULL REFERENCES tenant_sunat_profiles(tenant_id) ON DELETE CASCADE,
    tipo              VARCHAR(2)  NOT NULL CHECK (tipo IN ('RC','RA')),
    nombre_archivo    VARCHAR(120) NOT NULL,
    fecha_referencia  DATE        NOT NULL,
    ticket            VARCHAR(60),
    sunat_state       VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
    sunat_code        VARCHAR(10),
    sunat_description TEXT,
    sunat_notes       JSONB,
    xml_path          VARCHAR(500),
    cdr_path          VARCHAR(500),
    digest_value      VARCHAR(120),
    payload           JSONB       NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, nombre_archivo)
);

-- Operadores (PMS, ERP, ecommerce) que administran empresas emisoras.
-- Cada operador tiene sus propias API keys (varias activas => rotación con
-- solapamiento) y sólo ve las empresas que le pertenecen (relación 1:N).
CREATE TABLE IF NOT EXISTS operators (
    operator_id    VARCHAR(64)  PRIMARY KEY,
    nombre         VARCHAR(255) NOT NULL,
    activo         BOOLEAN      NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Claves API de cada operador. El hash se guarda con scrypt; la clave en claro
-- sólo se devuelve una vez, al crearla. `key_prefix` (los primeros caracteres
-- de la clave) permite acotar la búsqueda sin exponer el material.
CREATE TABLE IF NOT EXISTS operator_api_keys (
    id              UUID         PRIMARY KEY,
    operator_id     VARCHAR(64)  NOT NULL REFERENCES operators(operator_id) ON DELETE CASCADE,
    key_prefix      VARCHAR(16)  NOT NULL,
    key_hash        TEXT         NOT NULL,
    label           VARCHAR(120),
    last_used_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    revoked_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_oak_prefix ON operator_api_keys (key_prefix);

-- Propiedad 1:N: cada empresa pertenece a un operador. SET NULL al borrar el
-- operador: la empresa queda huérfana (reasignable por super-admin) sin perder
-- su historial de comprobantes.
ALTER TABLE tenant_sunat_profiles
    ADD COLUMN IF NOT EXISTS operator_id VARCHAR(64) REFERENCES operators(operator_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_tsp_operator ON tenant_sunat_profiles (operator_id);

-- Idempotencia de emisión. La clave la genera el cliente (típicamente un UUID) y
-- viaja en la cabecera `Idempotency-Key`. Un reintento por red inestable así no
-- emite un comprobante duplicado: choca contra el índice y se devuelve el
-- resultado anterior.
--
-- El índice es PARCIAL a propósito: los emisores que no envían la cabecera dejan
-- la columna en NULL y siguen funcionando sin cambios.
ALTER TABLE electronic_documents
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_documents_idempotency
    ON electronic_documents (tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- La misma protección para resúmenes (RC) y comunicaciones de baja (RA): un
-- reintento recupera el ticket anterior en vez de enviar otro documento.
ALTER TABLE summary_documents
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_summary_idempotency
    ON summary_documents (tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- SIRE — Registro de Ventas e Ingresos Electrónico (RVIE)
--
-- Sólo lectura: se descarga la propuesta que SUNAT construye con todos los CPE
-- que recibió del contribuyente y se contrasta con `electronic_documents`. No
-- se acepta, reemplaza ni registra preliminar: eso tiene efecto legal sobre el
-- registro del contribuyente y queda fuera de este servicio.
-- ---------------------------------------------------------------------------

-- Una fila por solicitud de propuesta. SUNAT responde con un ticket y el
-- archivo se genera de forma asíncrona, así que el ciclo de vida se persiste
-- para poder reanudar la consulta tras un reinicio del worker.
CREATE TABLE IF NOT EXISTS sire_solicitudes (
    id                       UUID         PRIMARY KEY,
    tenant_id                VARCHAR(64)  NOT NULL REFERENCES tenant_sunat_profiles(tenant_id) ON DELETE CASCADE,
    periodo                  CHAR(6)      NOT NULL,
    num_ticket               VARCHAR(30)  NOT NULL,
    estado                   VARCHAR(12)  NOT NULL DEFAULT 'SOLICITADO'
                               CHECK (estado IN ('SOLICITADO','PROCESANDO','LISTO','ERROR')),
    cod_estado_proceso       VARCHAR(4),
    des_estado_proceso       TEXT,
    nom_archivo_reporte      VARCHAR(255),
    cod_tipo_archivo_reporte VARCHAR(4),
    archivo_path             VARCHAR(500),
    cnt_registros            INT,
    last_error               TEXT,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

    UNIQUE (tenant_id, num_ticket)
);

CREATE INDEX IF NOT EXISTS idx_sire_solicitudes_periodo
    ON sire_solicitudes (tenant_id, periodo, created_at DESC);

-- Un registro por comprobante de la propuesta. La clave única replica la de
-- `electronic_documents` (tenant + tipo + serie + correlativo) para que el
-- emparejamiento de la conciliación sea directo.
--
-- `correlativo` es TEXT y no BIGINT: la propuesta incluye documentos con
-- numeración no numérica y consolidados diarios cuyo "número" es el inicial de
-- un rango.
CREATE TABLE IF NOT EXISTS sire_propuesta_items (
    id                   UUID         PRIMARY KEY,
    tenant_id            VARCHAR(64)  NOT NULL REFERENCES tenant_sunat_profiles(tenant_id) ON DELETE CASCADE,
    periodo              CHAR(6)      NOT NULL,
    -- El Anexo N.º 2 fija el CAR en 27 caracteres, pero la columna va holgada a
    -- propósito: un valor más largo del esperado abortaría la transacción y con
    -- ella la carga completa del periodo. Mejor guardarlo que perderlo todo.
    car_sunat            VARCHAR(40),
    tipo_comprobante     VARCHAR(2)   NOT NULL,
    serie                VARCHAR(20)  NOT NULL,
    correlativo          VARCHAR(20)  NOT NULL,
    correlativo_final    VARCHAR(20),
    fecha_emision        DATE,
    cliente_tipo_doc     VARCHAR(1),
    cliente_num_doc      VARCHAR(15),
    cliente_razon_social TEXT,
    moneda               VARCHAR(3)   NOT NULL DEFAULT 'PEN',
    monto_total          NUMERIC(14, 2) NOT NULL DEFAULT 0,
    raw                  JSONB        NOT NULL,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

    UNIQUE (tenant_id, periodo, tipo_comprobante, serie, correlativo)
);

CREATE INDEX IF NOT EXISTS idx_sire_items_periodo
    ON sire_propuesta_items (tenant_id, periodo);
