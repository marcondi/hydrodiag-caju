# HydroDiag AI — Diagnóstico Eletromecânico PCH/UHE

Aplicação web em português (modo escuro) para diagnóstico de falhas eletromecânicas em usinas hidrelétricas (PCH/UHE).

## O que faz

- Upload de diagramas em PDF ou foto, com envio sequencial de desenhos
- Consulta em texto livre de alarmes do supervisório
- Diagnóstico em 5 seções: localização no desenho, guia de multímetro, correção em campo, localização física e peças, próximo desenho
- Chat pós-diagnóstico que lê apenas o diagnóstico (sem reler os desenhos)

## Como rodar

```sh
bun install
bun run dev
```

## Stack

- Cliente: React + TypeScript + Tailwind
- Servidor: TypeScript (Bun)
- Banco: libSQL / Drizzle
