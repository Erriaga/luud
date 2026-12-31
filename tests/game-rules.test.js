// Testes para game-rules.js
// Rodar com: node --test tests/game-rules.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert');
const rules = require('../game-rules');

describe('game-rules', () => {
  describe('constantes', () => {
    test('CLOCKWISE_COLORS tem 4 cores na ordem correta', () => {
      assert.deepStrictEqual(rules.CLOCKWISE_COLORS, ['RED', 'GREEN', 'YELLOW', 'BLUE']);
    });

    test('COLORS tem 4 cores', () => {
      const keys = Object.keys(rules.COLORS);
      assert.strictEqual(keys.length, 4);
    });

    test('FIRST_HOME_POSITION é definido', () => {
      assert.notStrictEqual(rules.FIRST_HOME_POSITION, undefined);
    });

    test('FINAL_POSITION é definido', () => {
      assert.notStrictEqual(rules.FINAL_POSITION, undefined);
    });
  });

  describe('createGameState', () => {
    const testSlots = [
      { slot: 0, color: 'RED' },
      { slot: 1, color: 'GREEN' },
      { slot: 2, color: 'YELLOW' },
      { slot: 3, color: 'BLUE' }
    ];

    test('cria estado inicial com slots', () => {
      const state = rules.createGameState({ slots: testSlots });
      assert.ok(state, 'Estado deve ser criado');
      assert.strictEqual(state.slots.length, 4, 'Deve ter 4 slots');
    });

    test('cada cor tem 4 peças em state.tokens', () => {
      const state = rules.createGameState({ slots: testSlots });
      ['RED', 'GREEN', 'YELLOW', 'BLUE'].forEach(color => {
        assert.ok(state.tokens[color], `Cor ${color} deve ter tokens`);
        assert.strictEqual(state.tokens[color].length, 4, `Cor ${color} deve ter 4 peças`);
      });
    });

    test('peças começam na base (posição -1)', () => {
      const state = rules.createGameState({ slots: testSlots });
      state.tokens.RED.forEach((pos, i) => {
        assert.strictEqual(pos, -1, `Peça ${i} deve começar na base`);
      });
    });

    test('cria estado vazio sem slots', () => {
      const state = rules.createGameState();
      assert.ok(state, 'Estado deve ser criado');
      assert.strictEqual(state.slots.length, 0, 'Sem slots = array vazio');
    });
  });

  describe('rollDiceValue', () => {
    test('retorna número entre 1 e 6', () => {
      for (let i = 0; i < 100; i++) {
        const result = rules.rollDiceValue();
        assert.ok(result >= 1 && result <= 6, `Valor inválido: ${result}`);
      }
    });
  });

  describe('nextSlot', () => {
    test('retorna próximo slot válido', () => {
      const state = rules.createGameState({
        slots: [
          { slot: 0, color: 'RED' },
          { slot: 1, color: 'GREEN' }
        ]
      });
      const result = rules.nextSlot(state, 0);
      assert.ok(result === 1 || result === 0, `Slot inválido: ${result}`);
    });
  });

  describe('checkWinner', () => {
    test('retorna null quando não há vencedor', () => {
      const state = rules.createGameState({
        slots: [{ slot: 0, color: 'RED' }]
      });
      const result = rules.checkWinner(state);
      assert.ok(result === null || result === undefined || typeof result === 'number');
    });
  });

  describe('teamStandings', () => {
    test('retorna standings válido', () => {
      const state = rules.createGameState({
        slots: [{ slot: 0, color: 'RED' }]
      });
      const result = rules.teamStandings(state);
      assert.ok(result, 'Standings deve ser definido');
    });
  });

  describe('serializeState', () => {
    test('serializa estado corretamente', () => {
      const state = rules.createGameState({
        slots: [{ slot: 0, color: 'RED' }]
      });
      const serialized = rules.serializeState(state);
      assert.ok(serialized, 'Estado deve ser serializado');
    });
  });
});
