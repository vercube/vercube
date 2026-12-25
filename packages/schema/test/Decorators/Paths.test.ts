import { Controller, createApp, Get, MetadataResolver, Param, Post } from '@vercube/core';
import { Logger } from '@vercube/logger';
import { describe, expect, it, vi } from 'vitest';
import { Schema, SchemaPlugin, z } from '../../src';
import { SchemaRegistry } from '../../src/Services/SchemaRegistry';

@Controller('/moved')
class MovedController {
  @Get('/x')
  @Schema({ responses: { 200: { description: 'OK' } } })
  public x() {
    return {};
  }
}

@Controller('noslash')
class NoSlashController {
  @Get(String.raw`/:id(\d+)`)
  @Schema({ responses: { 200: { description: 'OK' } } })
  public get(@Param('id') id: string) {
    return { id };
  }
}

@Controller('/pages')
class PagesController {
  @Get('/:id?')
  @Schema({ responses: { 200: { description: 'A page, or the first one' } } })
  public page(@Param({ name: 'id', validationSchema: z.coerce.number().optional() }) id?: number) {
    return { id };
  }
}

@Controller('/items')
class ItemsController {
  // registered first, but the router answers `/items` with `list()`
  @Get('/:id?')
  @Schema({ operationId: 'getItem' })
  public item(@Param('id') id?: string) {
    return { id };
  }

  @Get('/')
  @Schema({ operationId: 'listItems' })
  public list() {
    return [];
  }

  @Post('/:id?')
  @Schema({ operationId: 'saveItem', request: { params: z.object({ id: z.string().uuid() }) } })
  public save(@Param('id') id?: string) {
    return { id };
  }
}

describe('documented paths', () => {
  it('should document the path the application serves the controller at', async () => {
    const app = await createApp({
      cfg: { requestLogging: false },
      setup: async (app) => {
        app.addPlugin(SchemaPlugin);
        app.container.get(MetadataResolver).setControllerPath(MovedController, '/v2');
        app.container.bind(MovedController);
        app.container.bind(NoSlashController);
      },
    });

    expect((await app.fetch(new Request('http://localhost/v2/x'))).status).toBe(200);

    const schema = await app.container.get(SchemaRegistry).generateSchema();

    expect(schema.paths['/v2/x']).toBeDefined();
    expect(schema.paths['/moved/x']).toBeUndefined();
    expect(schema.paths['/noslash/{id}']?.get?.parameters).toEqual([
      expect.objectContaining({
        name: 'id',
        in: 'path',
        required: true,
        schema: expect.objectContaining({ pattern: String.raw`\d+` }),
      }),
    ]);
  });

  it('should document an optional parameter as a path with it and one without', async () => {
    const app = await createApp({
      cfg: { requestLogging: false },
      setup: async (app) => {
        app.addPlugin(SchemaPlugin);
        app.container.bind(PagesController);
        app.container.bind(ItemsController);
      },
    });
    const warn = vi.spyOn(app.container.get(Logger), 'warn');
    const { paths } = await app.container.get(SchemaRegistry).generateSchema();

    expect(paths['/pages/{id}'].get).toMatchObject({
      operationId: 'PagesController_page',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'number' } }],
    });
    expect(paths['/pages'].get).toMatchObject({ operationId: 'PagesController_page_2' });
    expect(paths['/pages'].get?.parameters ?? []).toEqual([]);

    // a route of its own at the shorter path is the one documented there
    expect(paths['/items/'].get?.operationId).toBe('listItems');
    expect(paths['/items'].get).toBeUndefined();
    expect(await (await app.fetch(new Request('http://localhost/items'))).json()).toEqual([]);

    expect(paths['/items/{id}'].post).toMatchObject({ operationId: 'saveItem', parameters: [{ name: 'id', required: true }] });
    expect(paths['/items'].post).toMatchObject({ operationId: 'saveItem_2' });
    expect(paths['/items'].post?.parameters ?? []).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    await app.close();
  });
});

describe('@Schema without SchemaPlugin', () => {
  it('should do nothing instead of failing the boot', async () => {
    const app = await createApp({
      cfg: { requestLogging: false },
      setup: (app) => app.container.bind(MovedController),
    });

    expect((await app.fetch(new Request('http://localhost/moved/x'))).status).toBe(200);
    expect(app.container.getOptional(SchemaRegistry)).toBeNull();
  });
});
