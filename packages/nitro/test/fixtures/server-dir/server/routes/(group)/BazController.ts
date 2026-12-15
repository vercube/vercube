import { Controller, Get } from '@vercube/core';

// a route group of Nitro: the parentheses are glob characters in an ignore pattern
@Controller('/api/baz')
export class BazController {
  @Get('/')
  public index(): { name: string } {
    return { name: 'baz' };
  }
}
